import { useEffect, useRef, useState } from "react";
import { Alert, Modal, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { router, useLocalSearchParams } from "expo-router";
import { Ionicons } from "@expo/vector-icons";
import { supabase } from "@/lib/supabase";
import { useCachedLoad } from "@/lib/offline-cache";
import { DetailSkeleton } from "@/components/skeleton";
import { OfflineNotice } from "@/components/offline-notice";
import { confirmDialog } from "@/components/confirm";
import { EMPTY_BASKET, loadBasket, saveBasket } from "@/lib/basket";
import { DEFAULT_SIDES, loadMealOptions, loadRestaurantMenu, MAX_SIDES, NSHIMA_LINE, type MealOption, type MenuMeal } from "@/lib/restaurants";
import type { BasketItem } from "@/lib/orders";
import { fonts, ui } from "@/lib/theme";
import { kw } from "@/lib/format";
import { Photo } from "@/components/photo";
import { Checkbox, MkHeader, MkScreen, RedButton } from "@/components/mk";

const clean = (v: any) => (v && v !== "null" && v !== "undefined" ? String(v) : null);

/** Screen 4: meal detail. Add to Order, then Continue Shopping or Continue to Checkout. */
export default function MealDetail() {
  const { id, vendorId, vendorName, marketId, marketName } = useLocalSearchParams<{
    id: string;
    vendorId?: string;
    vendorName?: string;
    marketId?: string;
    marketName?: string;
  }>();
  const vendor = clean(vendorId);
  const [selected, setSelected] = useState<string[]>([]);
  const [preps, setPreps] = useState<string[]>([]); // chosen preparation option ids
  const [paid, setPaid] = useState<string[]>([]); // chosen extra / beverage / water option ids
  const [added, setAdded] = useState(false);
  const scroller = useRef<ScrollView>(null);

  // The restaurant's own price and photo come from its menu; a meal with no restaurant falls back to the main meal.
  const menuQ = useCachedLoad<MenuMeal[]>(`restaurant.${vendor}.menu`, () =>
    vendor ? loadRestaurantMenu(vendor) : Promise.resolve({ data: [] as MenuMeal[], error: null })
  );
  const baseQ = useCachedLoad<any>(`meal.${id}`, () => supabase.from("meals").select("*").eq("id", id).maybeSingle());
  const sidesQ = useCachedLoad<any[]>(`meal.${id}.sides`, () => supabase.from("meal_sides").select("name").eq("meal_id", id));

  // Preparations, sides, extras and drinks this restaurant offers for this meal (empty until LOKO adds them).
  const optQ = useCachedLoad<MealOption[]>(`restaurant.${vendor}.meal.${id}.options`, () =>
    vendor ? loadMealOptions(vendor, String(id)) : Promise.resolve({ data: [] as MealOption[], error: null })
  );
  const opts = optQ.data || [];
  const prepOpts = opts.filter((o) => o.kind === "preparation");
  const sideOpts = opts.filter((o) => o.kind === "side");
  const paidGroups = [
    { title: "Paid extras", items: opts.filter((o) => o.kind === "extra") },
    { title: "Drinks & Beverages", items: opts.filter((o) => o.kind === "beverage" || o.kind === "water") },
  ].filter((g) => g.items.length > 0);

  const fromMenu = (menuQ.data || []).find((m) => m.meal_id === id);
  const base = baseQ.data;
  const meal = fromMenu
    ? { name: fromMenu.name, price: Number(fromMenu.price), image_url: fromMenu.image_url }
    : base
      ? { name: base.name, price: Number(base.price), image_url: base.image_url }
      : null;

  // Restaurant's own free sides first; otherwise the meal's usual sides.
  const sideNames: string[] = sideOpts.length ? sideOpts.map((o) => o.name) : (sidesQ.data || []).map((x: any) => x.name);
  const sides = (sideNames.length ? sideNames : DEFAULT_SIDES).slice(0, MAX_SIDES);
  const sidesKey = sides.join("|");
  useEffect(() => {
    setSelected(sides);
  }, [sidesKey]);

  const prepKey = prepOpts.map((o) => o.id).join("|");
  useEffect(() => {
    setPreps(prepOpts.length === 1 ? [prepOpts[0].id] : []);
    setPaid([]);
  }, [prepKey]);

  function togglePrep(optId: string) {
    if (prepOpts.length === 1) return; // one fixed offering
    setAdded(false);
    setPreps((cur) => (cur.includes(optId) ? cur.filter((x) => x !== optId) : [...cur, optId]));
  }

  function togglePaid(optId: string) {
    setAdded(false);
    setPaid((cur) => (cur.includes(optId) ? cur.filter((x) => x !== optId) : [...cur, optId]));
  }

  function toggleSide(name: string) {
    setAdded(false);
    setSelected((cur) => (cur.includes(name) ? cur.filter((x) => x !== name) : cur.length >= MAX_SIDES ? cur : [...cur, name]));
  }

  async function add() {
    if (!meal) return;
    if (optQ.loading && !optQ.data) return; // wait for this restaurant's choices to load
    let basket = await loadBasket();
    const mk = clean(marketId) || clean(basket.marketId);
    if (!vendor || !mk) {
      router.replace("/(customer)");
      return;
    }
    // One restaurant per order
    if (basket.items.length && clean(basket.vendorId) && basket.vendorId !== vendor) {
      const ok = await confirmDialog({
        title: "One restaurant per order",
        message: `Your basket has meals from ${basket.vendorName || "another restaurant"}. Finish that order first, or clear it to order from ${clean(vendorName) || "this restaurant"}.`,
        confirmLabel: "Clear basket",
        cancelLabel: "Keep order",
        destructive: true,
      });
      if (!ok) return;
      basket = { ...EMPTY_BASKET };
    }
    if (prepOpts.length > 0 && preps.length === 0) {
      Alert.alert("Choose a preparation", "Please tick at least one preparation.");
      return;
    }
    const sidesNow = [...selected];
    let items: BasketItem[] = [...basket.items];
    const put = (line: BasketItem) => {
      const found = items.find((i) => i.meal_id === line.meal_id && (i.option_id || "") === (line.option_id || "") && i.sides.join() === line.sides.join());
      items = found
        ? items.map((i) => (i === found ? { ...i, price: line.price, quantity: i.quantity + 1 } : i))
        : [...items, line];
    };
    if (prepOpts.length > 0) {
      // each chosen preparation is its own basket line with its own price
      prepOpts
        .filter((o) => preps.includes(o.id))
        .forEach((o) =>
          put({ meal_id: String(id), name: meal.name, prep: o.name, option_id: o.id, kind: "meal", price: Number(o.price), quantity: 1, sides: sidesNow })
        );
    } else {
      put({ meal_id: String(id), name: meal.name, kind: "meal", price: meal.price, quantity: 1, sides: sidesNow });
    }
    // paid extras, beverages and water are their own lines; quantities are changed in the basket
    paidGroups
      .flatMap((g) => g.items)
      .filter((o) => paid.includes(o.id))
      .forEach((o) => put({ meal_id: String(id), name: o.name, option_id: o.id, kind: "extra", price: Number(o.price), quantity: 1, sides: [] }));
    await saveBasket({
      marketId: mk,
      marketName: clean(marketName) || basket.marketName || null,
      vendorId: vendor,
      vendorName: clean(vendorName) || basket.vendorName || null,
      items,
    });
    setAdded(true);
  }

  if ((menuQ.failed && baseQ.failed) || (!meal && baseQ.failed)) {
    return (
      <MkScreen>
        <MkHeader title="Meal" />
        <OfflineNotice onRetry={() => { menuQ.reload(); baseQ.reload(); }} />
      </MkScreen>
    );
  }
  if (!meal) {
    return (
      <MkScreen>
        <MkHeader title="Meal" />
        <DetailSkeleton />
      </MkScreen>
    );
  }

  // Running total of what is ticked. Each preparation keeps its own price; quantities are set in the basket.
  const foodSum = prepOpts.length > 0
    ? prepOpts.filter((o) => preps.includes(o.id)).reduce((n, o) => n + Number(o.price), 0)
    : meal.price;
  const paidSum = paidGroups.flatMap((g) => g.items).filter((o) => paid.includes(o.id)).reduce((n, o) => n + Number(o.price), 0);
  const total = foodSum + paidSum;
  const addedCount = added ? Math.max(1, preps.length) + paid.length : 0;
  const goMenu = () =>
    router.replace({
      pathname: "/(customer)/restaurant/[id]",
      params: { id: String(vendor) },
    });

  return (
    <MkScreen>
      <MkHeader
        title={meal.name}
        subtitle={[clean(vendorName), clean(marketName)].filter(Boolean).join(" · ") || undefined}
      />
      <ScrollView ref={scroller} contentContainerStyle={{ paddingBottom: 20 }} showsVerticalScrollIndicator={false}>
        <View style={s.photoWrap}>
          <Photo uri={meal.image_url} name={meal.name} height={210} hideLabel contentPosition="top" />
        </View>

        <View style={{ paddingHorizontal: 16 }}>
          <Text style={s.title}>{meal.name}</Text>
          <Text style={s.desc}>{NSHIMA_LINE}</Text>

          {prepOpts.length > 0 ? (
            <>
              <Text style={s.h}>{prepOpts.length > 1 ? "Choose preparation type:" : "Preparation:"}</Text>
              <View style={s.group}>
                {prepOpts.map((o, i) => (
                  <OptionRow key={o.id} last={i === prepOpts.length - 1} name={o.name} price={Number(o.price)} on={preps.includes(o.id)} onPress={() => togglePrep(o.id)} />
                ))}
              </View>
            </>
          ) : null}

          <Text style={s.h}>Sides &amp; Extras</Text>
          <Text style={s.hint}>Free sides. Choose up to {MAX_SIDES}.</Text>
          <View style={s.group}>
            {sides.map((name, i) => (
              <OptionRow key={name} last={i === sides.length - 1} name={name} on={selected.includes(name)} onPress={() => toggleSide(name)} />
            ))}
          </View>

          {paidGroups.map((g) => (
            <View key={g.title}>
              <Text style={s.h}>{g.title}</Text>
              <View style={s.group}>
                {g.items.map((o, i) => (
                  <OptionRow key={o.id} last={i === g.items.length - 1} name={o.name} price={Number(o.price)} on={paid.includes(o.id)} onPress={() => togglePaid(o.id)} />
                ))}
              </View>
            </View>
          ))}
        </View>
      </ScrollView>

      <View style={s.footer}>
        <View style={s.totalRow}>
          <Text style={s.totalLabel}>Total</Text>
          <Text style={s.totalValue}>{kw(total)}</Text>
        </View>
        <RedButton label="Add to Basket" icon="cart-outline" onPress={add} />
      </View>

      <Modal visible={added} transparent animationType="fade" onRequestClose={() => setAdded(false)}>
        <Pressable style={s.backdrop} onPress={() => setAdded(false)}>
          <Pressable style={s.sheet} onPress={() => {}}>
            <View style={s.tick}>
              <Ionicons name="checkmark" size={34} color="#fff" />
            </View>
            <Text style={s.addedTitle}>{addedCount === 1 ? "Item Added to Basket!" : "Items Added to Basket!"}</Text>
            <Text style={s.addedText}>Your selection has been added successfully.</Text>
            <RedButton label="Proceed to Checkout" onPress={() => { setAdded(false); router.push("/(customer)/basket"); }} style={{ alignSelf: "stretch", marginTop: 18 }} />
            <Pressable onPress={() => { setAdded(false); goMenu(); }} style={s.outline}>
              <Text style={s.outlineText}>Continue Shopping</Text>
            </Pressable>
          </Pressable>
        </Pressable>
      </Modal>
    </MkScreen>
  );
}

/** Text row: checkbox, name, price (green) when it costs something. No photos, no quantity. */
function OptionRow({ name, price, on, onPress, last }: { name: string; price?: number; on: boolean; onPress: () => void; last?: boolean }) {
  return (
    <Pressable onPress={onPress} style={[s.optRow, !last && s.optRule]}>
      <Checkbox on={on} />
      <Text style={s.sideText}>{name}</Text>
      {price != null ? <Text style={s.optPrice}>{kw(price)}</Text> : null}
    </Pressable>
  );
}

const s = StyleSheet.create({
  photoWrap: { marginHorizontal: 16, marginTop: 14, borderRadius: 14, overflow: "hidden" },
  title: { fontFamily: fonts.display, fontSize: 22, color: ui.ink, marginTop: 14 },
  desc: { fontFamily: fonts.body, fontSize: 13.5, lineHeight: 19, color: ui.sub, marginTop: 4 },
  h: { fontFamily: fonts.title, fontSize: 15.5, color: ui.ink, marginTop: 20, marginBottom: 8 },
  hint: { fontFamily: fonts.body, fontSize: 12, color: ui.sub, marginTop: -4, marginBottom: 8 },
  group: { borderWidth: 1, borderColor: ui.line, borderRadius: 12, overflow: "hidden", backgroundColor: "#fff" },
  optRow: { flexDirection: "row", alignItems: "center", paddingVertical: 12, paddingHorizontal: 14 },
  optRule: { borderBottomWidth: 1, borderBottomColor: ui.line },
  sideText: { fontFamily: fonts.bodySemi, fontSize: 14, color: ui.ink, marginLeft: 14, flex: 1 },
  optPrice: { fontFamily: fonts.title, fontSize: 14, color: ui.red },
  footer: { paddingHorizontal: 16, paddingTop: 10, paddingBottom: 10, backgroundColor: "#fff", borderTopWidth: 1, borderTopColor: ui.line },
  totalRow: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", marginBottom: 10 },
  totalLabel: { fontFamily: fonts.title, fontSize: 16, color: ui.ink },
  totalValue: { fontFamily: fonts.display, fontSize: 18, color: ui.ink },
  backdrop: { flex: 1, backgroundColor: "rgba(0,0,0,0.45)", alignItems: "center", justifyContent: "center", padding: 24 },
  sheet: { width: "100%", maxWidth: 380, backgroundColor: "#fff", borderRadius: 20, padding: 22, alignItems: "center" },
  tick: { width: 64, height: 64, borderRadius: 32, backgroundColor: "#1F9D55", alignItems: "center", justifyContent: "center" },
  addedTitle: { fontFamily: fonts.display, fontSize: 20, color: ui.ink, marginTop: 14, textAlign: "center" },
  addedText: { fontFamily: fonts.body, fontSize: 13.5, color: ui.sub, marginTop: 6, textAlign: "center" },
  outline: { alignSelf: "stretch", height: 54, marginTop: 10, borderRadius: 14, borderWidth: 1.5, borderColor: ui.btn, alignItems: "center", justifyContent: "center" },
  outlineText: { fontFamily: fonts.title, fontSize: 15, color: ui.btn },
});
