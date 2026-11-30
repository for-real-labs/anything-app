import { readFileSync } from "node:fs";
import { Environment, SignedDataVerifier } from "@apple/app-store-server-library";

const PACKS = new Map([
  ["com.forreallabs.anythingapp.credits.small", 200],
  ["com.forreallabs.anythingapp.credits.large", 1000],
]);

export function purchaseDetails(transaction) {
  const amount = PACKS.get(transaction.productId);
  if (!amount || transaction.type !== "Consumable" || transaction.quantity !== 1 ||
      typeof transaction.transactionId !== "string" ||
      !/^\d{1,30}$/.test(transaction.transactionId) ||
      typeof transaction.appAccountToken !== "string" ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(transaction.appAccountToken))
    throw new Error("Unsupported credit purchase");

  return {
    store_environment: transaction.environment,
    purchase_id: transaction.transactionId,
    uid: transaction.appAccountToken.toLowerCase(),
    sku: transaction.productId,
    amount,
  };
}

export function createStoreVerifier(sandbox) {
  const environment = sandbox ? Environment.SANDBOX : Environment.PRODUCTION;
  const root = readFileSync(new URL("./AppleRootCA-G3.cer", import.meta.url));
  return new SignedDataVerifier([root], true, environment, "com.forreallabs.anythingapp", 6829362322);
}
