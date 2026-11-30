import { supabase } from "@/lib/supabase";

export type Restaurant = {
  id: string;
  market_id: string;
  name: string;
  image_url: string | null;
  stand_number: string | null;
  cuisine: string | null;
  description: string | null;
  rating: number | null;
  rating_count: number | null;
  is_open: boolean;
};

export type MenuMeal = {
  meal_id: string;
  name: string;
  description: string | null;
  price: number;
  image_url: string | null;
  prep_time: string | null;
  /** Lowest preparation price, or the meal price when it has no preparations. */
  from_price?: number | null;
  /** How many preparations the restaurant offers for this meal. */
  prep_count?: number | null;
};

export type OptionKind = "preparation" | "side" | "extra" | "beverage" | "water";

/** One thing a customer can pick for a meal: a preparation, a free side, a paid extra, a beverage or water. */
export type MealOption = { id: string; kind: OptionKind; name: string; price: number; sort_order: number };

/** The five preparations LOKO supports. */
export const PREPARATIONS = ["Boiled", "Grilled", "Fried", "Smoked", "Stewed"] as const;

/** Restaurants customers may see (no phone or payout numbers). One market, or all when null. */
export const loadRestaurants = (marketId: string | null = null) =>
  supabase.rpc("app_restaurants", { p_market: marketId }) as unknown as PromiseLike<{ data: Restaurant[] | null; error: any }>;

/** One restaurant's own menu with its own prices and photos. */
export const loadRestaurantMenu = (vendorId: string) =>
  supabase.rpc("app_restaurant_menu", { p_vendor: vendorId }) as unknown as PromiseLike<{ data: MenuMeal[] | null; error: any }>;

/** Preparations, sides, extras and beverages one restaurant offers for one meal. */
export const loadMealOptions = (vendorId: string, mealId: string) =>
  supabase.rpc("app_meal_options", { p_vendor: vendorId, p_meal: mealId }) as unknown as PromiseLike<{ data: MealOption[] | null; error: any }>;

export const standLabel = (stand?: string | null) => {
  const s = String(stand || "").trim();
  if (!s) return "";
  return /^stand\b/i.test(s) ? s : `Stand ${s}`;
};

export const NSHIMA_LINE = "Prepared and served with nshima.";
export const DEFAULT_SIDES = ["Beans", "Okra", "Rape"];
export const MAX_SIDES = 3;
