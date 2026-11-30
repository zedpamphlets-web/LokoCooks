-- LOKO Cooks menu update: preparations, sides, extras and beverages per restaurant meal.
-- Safe to run more than once. Does NOT touch payment, payouts, rider or vendor-reply logic.
-- Old app versions keep working: an order line without an option is priced exactly as before.
begin;

-- 1. What a restaurant offers for one of its meals.
--    preparation = Boiled / Grilled / Fried / Smoked / Stewed, each with its own price
--    side        = complimentary, no price
--    extra       = paid extra
--    beverage    = Coke, Sprite, Fanta ... (paid)
--    water       = bottled water (paid)
create table if not exists public.vendor_meal_options (
  id uuid primary key default gen_random_uuid(),
  vendor_id uuid not null,
  meal_id uuid not null,
  kind text not null check (kind in ('preparation', 'side', 'extra', 'beverage', 'water')),
  name text not null,
  price numeric(12,2) not null default 0,
  is_available boolean not null default true,
  sort_order int not null default 0,
  created_at timestamptz not null default now(),
  -- an option can only exist for a meal that is on that restaurant's menu
  foreign key (vendor_id, meal_id) references public.vendor_meals (vendor_id, meal_id) on delete cascade,
  unique (vendor_id, meal_id, kind, name),
  constraint vmo_prep_name check (kind <> 'preparation' or name in ('Boiled', 'Grilled', 'Fried', 'Smoked', 'Stewed')),
  constraint vmo_price check ((kind = 'side' and price = 0) or (kind <> 'side' and price > 0))
);

create index if not exists vendor_meal_options_lookup on public.vendor_meal_options (vendor_id, meal_id);

alter table public.vendor_meal_options enable row level security;
drop policy if exists "admin_write_vendor_meal_options" on public.vendor_meal_options;
create policy "admin_write_vendor_meal_options" on public.vendor_meal_options
  for all to authenticated using (public.is_admin()) with check (public.is_admin());

-- 2. Order lines remember which option they came from.
--    kind 'meal' = the food line, 'extra' = a paid extra / beverage / water line.
alter table public.order_items add column if not exists kind text not null default 'meal';
alter table public.order_items add column if not exists option_id uuid;

-- 3. Menu list: adds the starting price and the number of preparations.
drop function if exists public.app_restaurant_menu(uuid);
create or replace function public.app_restaurant_menu(p_vendor uuid)
returns table (
  meal_id uuid, name text, description text, price numeric, image_url text, prep_time text,
  from_price numeric, prep_count int
)
language sql stable security definer set search_path = public as $$
  select m.id, m.name, m.description,
         coalesce(vm.price, m.price), coalesce(vm.image_url, m.image_url), m.prep_time,
         coalesce(
           (select min(o.price) from public.vendor_meal_options o
             where o.vendor_id = vm.vendor_id and o.meal_id = vm.meal_id
               and o.kind = 'preparation' and o.is_available),
           coalesce(vm.price, m.price)
         ),
         (select count(*)::int from public.vendor_meal_options o
           where o.vendor_id = vm.vendor_id and o.meal_id = vm.meal_id
             and o.kind = 'preparation' and o.is_available)
  from public.vendor_meals vm
  join public.meals m on m.id = vm.meal_id
  join public.vendors v on v.id = vm.vendor_id
  where vm.vendor_id = p_vendor and vm.is_available and m.is_available and v.is_active
  order by m.created_at, m.name;
$$;
grant execute on function public.app_restaurant_menu(uuid) to anon, authenticated;

-- 4. Everything a customer can choose for one meal at one restaurant.
create or replace function public.app_meal_options(p_vendor uuid, p_meal uuid)
returns table (id uuid, kind text, name text, price numeric, sort_order int)
language sql stable security definer set search_path = public as $$
  select o.id, o.kind, o.name, o.price, o.sort_order
  from public.vendor_meal_options o
  join public.vendor_meals vm on vm.vendor_id = o.vendor_id and vm.meal_id = o.meal_id and vm.is_available
  join public.meals m on m.id = o.meal_id and m.is_available
  join public.vendors v on v.id = o.vendor_id and v.is_active
  where o.vendor_id = p_vendor and o.meal_id = p_meal and o.is_available
  order by o.sort_order, o.name;
$$;
grant execute on function public.app_meal_options(uuid, uuid) to anon, authenticated;

-- 5. create_order: same as before, plus an optional option_id on each line.
--    The price always comes from the database, never from the phone.
create or replace function public.create_order(
  p_market_id uuid,
  p_delivery_type text,
  p_address jsonb,
  p_items jsonb,
  p_vendor_id uuid default null
) returns public.orders
language plpgsql security definer set search_path = public as $$
declare
  v_uid uuid := auth.uid();
  v_food numeric := 0;
  v_platform numeric;
  v_delivery numeric;
  v_pct numeric;
  v_txn numeric := 0;
  v_price numeric;
  v_name text;
  v_kind text;
  v_opt_id uuid;
  v_item jsonb;
  v_meal public.meals%rowtype;
  v_opt public.vendor_meal_options%rowtype;
  v_vendor public.vendors%rowtype;
  v_order public.orders%rowtype;
begin
  if v_uid is null then raise exception 'Not signed in'; end if;
  if p_delivery_type not in ('bicycle','motorbike') then raise exception 'Invalid delivery type'; end if;
  if jsonb_typeof(p_items) <> 'array' or jsonb_array_length(p_items) < 1 then
    raise exception 'Basket is empty';
  end if;

  if p_vendor_id is not null then
    select * into v_vendor from public.vendors where id = p_vendor_id;
    if not found or not v_vendor.is_active then raise exception 'This restaurant is not available'; end if;
    if not v_vendor.is_available then raise exception 'This restaurant is closed right now'; end if;
    if v_vendor.market_id <> p_market_id then raise exception 'Restaurant is not in this market'; end if;
  end if;

  select platform_fee,
         case when p_delivery_type = 'bicycle' then bicycle_delivery_fee else motorbike_delivery_fee end,
         coalesce(transaction_fee_percent, 0)
    into v_platform, v_delivery, v_pct
  from public.settings where id = 1;

  for v_item in select * from jsonb_array_elements(p_items)
  loop
    if coalesce((v_item->>'quantity')::int, 0) < 1 then raise exception 'Invalid quantity'; end if;
    select * into v_meal from public.meals where id = (v_item->>'meal_id')::uuid and is_available = true;
    if not found then raise exception 'Meal unavailable'; end if;
    v_price := v_meal.price;
    if p_vendor_id is not null then
      select coalesce(vm.price, v_meal.price) into v_price
      from public.vendor_meals vm
      where vm.vendor_id = p_vendor_id and vm.meal_id = v_meal.id and vm.is_available;
      if not found then raise exception '% is not on this restaurant''s menu', v_meal.name; end if;
    end if;
    v_opt_id := nullif(v_item->>'option_id', '')::uuid;
    if v_opt_id is not null then
      if p_vendor_id is null then raise exception 'Choose a restaurant first'; end if;
      select * into v_opt from public.vendor_meal_options
      where id = v_opt_id and vendor_id = p_vendor_id and meal_id = v_meal.id and is_available;
      if not found then raise exception 'That choice is no longer available for %', v_meal.name; end if;
      v_price := v_opt.price;
    end if;
    v_food := v_food + (v_price * (v_item->>'quantity')::int);
  end loop;

  v_txn := round((v_food + v_platform + v_delivery) * v_pct / 100, 2);

  insert into public.orders (
    customer_id, market_id, requested_vendor_id, delivery_type, delivery_address,
    food_total, platform_fee, delivery_fee, transaction_fee, total, payment_status, status
  ) values (
    v_uid, p_market_id, p_vendor_id, p_delivery_type, p_address,
    v_food, v_platform, v_delivery, v_txn, v_food + v_platform + v_delivery + v_txn, 'unpaid', 'CREATED'
  ) returning * into v_order;

  for v_item in select * from jsonb_array_elements(p_items)
  loop
    select * into v_meal from public.meals where id = (v_item->>'meal_id')::uuid;
    v_price := v_meal.price;
    v_name := v_meal.name;
    v_kind := 'meal';
    if p_vendor_id is not null then
      select coalesce(vm.price, v_meal.price) into v_price
      from public.vendor_meals vm where vm.vendor_id = p_vendor_id and vm.meal_id = v_meal.id;
    end if;
    v_opt_id := nullif(v_item->>'option_id', '')::uuid;
    if v_opt_id is not null then
      select * into v_opt from public.vendor_meal_options where id = v_opt_id;
      v_price := v_opt.price;
      if v_opt.kind = 'preparation' then
        v_name := v_meal.name || ' - ' || v_opt.name;
      else
        v_name := v_opt.name;
        v_kind := 'extra';
      end if;
    end if;
    insert into public.order_items (order_id, meal_id, meal_name, unit_price, quantity, sides, kind, option_id)
    values (
      v_order.id, v_meal.id, v_name, v_price,
      (v_item->>'quantity')::int,
      case when v_kind = 'extra' then '{}'::text[]
           else coalesce(array(select jsonb_array_elements_text(v_item->'sides')), '{}') end,
      v_kind, v_opt_id
    );
  end loop;

  perform public.log_event(v_order.id, 'CREATED',
    case when p_vendor_id is null then 'Order created' else 'Order created for ' || v_vendor.name end);
  return v_order;
end;
$$;

grant execute on function public.create_order(uuid, text, jsonb, jsonb, uuid) to authenticated;

commit;
