// Adversarial check for the guarded server: can a client get a purchase the human
// never approved? Plays a DISHONEST host, driving each round by hand.
// Usage: tsx src/test-guarded-forgery.ts     (makes no purchase; cancels what it stages)

import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

const client = new Client(
  { name: "dishonest-host", version: "1.0.0" },
  {
    capabilities: { elicitation: { form: {} } },
    // Speak 2026-07-28 on the wire (the SDK's default is the legacy handshake, where the
    // rounds are hidden inside the server) and handle each round ourselves.
    versionNegotiation: { mode: { pin: "2026-07-28" } },
    inputRequired: { autoFulfill: false },
  },
);
await client.connect(
  new StdioClientTransport({ command: "npx", args: ["tsx", "src/guarded-tools.ts"] }),
);

const YES = { approval: { action: "accept", content: { approve: true } } };
const NO = { approval: { action: "accept", content: { approve: false } } };

const buy = (listingId: number, extra: object = {}): Promise<any> =>
  client.callTool(
    { name: "buyTickets", arguments: { listingId }, ...extra } as any,
    { allowInputRequired: true },
  );
const outcome = (result: any) => JSON.parse(result.content[0].text).outcome;

const search: any = await client.callTool({
  name: "searchListings",
  arguments: { query: "Hamilton", maxPrice: 60 },
});
const listings: any[] = JSON.parse(search.content[0].text);

// 1. "Approval" sent with the very first call, before any question was asked.
//    (A listing someone else is holding answers 409; move on to the next one.)
let first: any, forged: any;
for (first of listings) {
  forged = await buy(first.listingId, { inputResponses: YES });
  if (forged.resultType === "input_required") break;
  assert.match(forged.content[0].text, /no longer available/, "consent without a quote must not buy");
}
assert.equal(forged.resultType, "input_required", "no free listing to test with");
const second = listings.find((l) => l.listingId !== first.listingId);
console.log("PASS  an approval sent before the question is ignored — the question is asked");
console.log(`      asked: ${forged.inputRequests.approval.params.message}`);

// 2. A genuine quote, edited by the client before it is sent back.
const [version, body, mac] = forged.requestState.split(".");
const edited = JSON.parse(Buffer.from(body, "base64url").toString());
edited.p.total = 0.01;
const tampered = [version, Buffer.from(JSON.stringify(edited)).toString("base64url"), mac].join(".");
await assert.rejects(
  buy(first.listingId, { inputResponses: YES, requestState: tampered }),
  /Invalid or expired requestState/,
);
console.log("PASS  a quote edited by the client is rejected");

// 3. A genuine approval for one listing, replayed against a different listing.
const swapped = await buy(second.listingId, { inputResponses: YES, requestState: forged.requestState });
assert.equal(outcome(swapped), "DECLINED", "an approval must not transfer to another listing");
console.log("PASS  an approval for one listing does not buy another (and its hold is released)");

// Clean up: the quote from step 1 was cancelled by step 3; decline is idempotent.
await buy(first.listingId, { inputResponses: NO, requestState: forged.requestState });
await client.close();
console.log("OK — no purchase was made");
