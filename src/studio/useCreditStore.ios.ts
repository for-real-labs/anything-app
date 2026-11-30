import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "./client";
import type { Purchase } from "expo-iap";

const packs = new Map([
  ["com.forreallabs.anythingapp.credits.small", 349],
  ["com.forreallabs.anythingapp.credits.large", 699],
]);
type Store = typeof import("expo-iap");

export function useCreditStore(
  userId: string | undefined,
  enabled: boolean,
  refresh: () => Promise<void>
) {
  const [products, setProducts] = useState<{ id: string; label: string }[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const store = useRef<Store | null>(null);
  const processing = useRef(new Set<string>());
  const purchaseInFlight = useRef(false);
  const currentUser = useRef(userId);
  currentUser.current = userId;

  const redeem = useCallback(async (purchase: Purchase, iap: Store) => {
    if (purchase.store !== "apple" || !packs.has(purchase.productId) ||
        !purchase.purchaseToken || !userId || currentUser.current !== userId ||
        ("appAccountToken" in purchase && purchase.appAccountToken?.toLowerCase() !== userId) ||
        processing.current.has(purchase.id)) return;
    processing.current.add(purchase.id);
    try {
      await api("/credits/redeem", { transaction: purchase.purchaseToken });
      await iap.finishTransaction({ purchase, isConsumable: true });
      await refresh();
    } finally {
      processing.current.delete(purchase.id);
    }
  }, [refresh, userId]);

  const sync = useCallback(async () => {
    const iap = store.current;
    if (!iap) return;
    setError("");
    try {
      const pending = await iap.getPendingTransactionsIOS();
      await Promise.all(pending.map((purchase) => redeem(purchase, iap)));
    } catch {
      setError("Couldn’t sync your credits. Try again.");
    }
  }, [redeem]);

  useEffect(() => {
    setProducts([]);
    setError("");
    setBusy(false);
    if (!enabled || !userId) return;
    let active = true;
    let dispose = () => {};
    void (async () => {
      try {
        const iap = await import("expo-iap");
        if (!active) return;
        const updates = iap.purchaseUpdatedListener((purchase) => {
          void redeem(purchase, iap)
            .catch(() => { if (active) setError("Couldn’t add your credits. Tap Sync purchases to retry."); })
            .finally(() => { if (active) setBusy(false); });
        });
        const errors = iap.purchaseErrorListener((failure) => {
          if (!active) return;
          setBusy(false);
          if (failure.code !== iap.ErrorCode.UserCancelled)
            setError("The App Store couldn’t start the purchase.");
        });
        dispose = () => { updates.remove(); errors.remove(); };
        const connected = await iap.initConnection();
        if (!active) return;
        if (!connected) throw new Error("StoreKit unavailable");
        store.current = iap;
        await sync();
        const items = await iap.fetchProducts({ skus: [...packs.keys()], type: "in-app" });
        if (active) setProducts((items ?? []).map((item) => ({
          id: item.id, label: `${packs.get(item.id)} credits · ${item.displayPrice}`,
        })).filter((item) => packs.has(item.id)));
      } catch {
        if (active) setError("Credit packs are temporarily unavailable.");
      }
    })();
    return () => { active = false; dispose(); store.current = null; };
  }, [enabled, redeem, sync, userId]);

  async function buy(productId: string) {
    const iap = store.current;
    if (!iap || !userId || purchaseInFlight.current) return;
    purchaseInFlight.current = true;
    setError("");
    setBusy(true);
    try {
      await iap.requestPurchase({
        type: "in-app",
        request: { apple: { sku: productId, appAccountToken: userId } },
      });
    } catch (failure) {
      if ((failure as { code?: string }).code !== iap.ErrorCode.UserCancelled)
        setError("The App Store couldn’t start the purchase.");
    } finally {
      purchaseInFlight.current = false;
      setBusy(false);
    }
  }

  return { products, busy, error, buy, sync };
}
