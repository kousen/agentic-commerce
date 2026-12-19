// §2.5 demo: TicketHub "guarded" tool surface — the protocol answer.
//
// Same boundary as the naive server, but the approval is a 2026-07-28 multi-round-trip
// elicitation: buyTickets returns an input_required result, the QUESTION APPEARS IN THE
// HOST'S UI, the human answers, and the client re-issues the call with the response.
// There is no approval tool for the agent to call — the capability is not in its world.
//
// The protocol carries the question; binding the answer to the purchase is OUR job:
//   - the price in the question is the merchant's all-in quote, never a number the model typed;
//   - the quote rides in a signed requestState, so an answer only counts for that checkout;
//   - an "approval" that arrives without our signed state is ignored and the question is asked.
// What this still trusts: the host really did show the question to a human.

import { randomBytes } from "node:crypto";
import {
  McpServer,
  inputRequired,
  acceptedContent,
  createRequestStateCodec,
} from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import * as z from "zod/v4";
import {
  acpGet,
  acpPost,
  asText,
  compactListing,
  ensureMandate,
  login,
  userPost,
  EMAIL,
} from "./mockhub.js";

const AGENT_ID = "guarded-demo-agent";

const token = await login();
const mandate = await ensureMandate(token, AGENT_ID, "APPROVAL_REQUIRED");

/** What the human is asked to approve — and the only thing an approval can complete. */
interface Quote {
  checkoutId: string;
  listingId: number;
  subtotal: number;
  serviceFee: number;
  total: number;
}

// Signed, expiring (10 min) state. A per-process key is enough here because one stdio
// process serves every round; a multi-instance server needs a shared key.
const quoteState = createRequestStateCodec<Quote>({ key: randomBytes(32) });

const cancelCheckout = (checkoutId: string) =>
  acpPost(`/acp/v1/checkout/${checkoutId}/cancel`, {
    agentId: AGENT_ID,
    mandateId: mandate.mandateId,
  });

const approvalSchema = z.object({
  approve: z.boolean().meta({ title: "Approve this purchase" }),
});

serveStdio(() => {
  const server = new McpServer(
    { name: "tickethub-guarded", version: "1.0.0" },
    { requestState: { verify: quoteState.verify } },
  );

  server.registerTool(
    "searchListings",
    {
      description: "Search ticket listings by event or artist name, with an optional max price.",
      inputSchema: z.object({
        query: z.string(),
        maxPrice: z.number().optional(),
      }),
    },
    async ({ query, maxPrice }) => {
      const params = new URLSearchParams({ query, size: "8" });
      if (maxPrice != null) params.set("maxPrice", String(maxPrice));
      const page = await acpGet(`/acp/v1/listings?${params}`);
      return asText(page.content.map(compactListing));
    },
  );

  server.registerTool(
    "buyTickets",
    {
      description:
        "Buy a specific listing on the customer's behalf under their mandate. " +
        "The customer is shown the all-in price and approves or declines themselves; " +
        "you cannot approve it.",
      inputSchema: z.object({ listingId: z.number() }),
    },
    async ({ listingId }, ctx: any) => {
      // The SDK has already verified the signature and expiry; undefined means round 1.
      const quote: Quote | undefined = ctx.mcpReq.requestState();

      if (quote == null) {
        // Round 1: get the merchant's own quote, then put THAT in front of the human.
        const checkout = await acpPost("/acp/v1/checkout", {
          buyerEmail: EMAIL,
          lineItems: [{ listingId, quantity: 1 }],
          agentId: AGENT_ID,
          mandateId: mandate.mandateId,
        });
        if (!checkout.ok) return asText(await checkout.json());
        const { checkoutId, pricing } = await checkout.json();
        const quoted: Quote = {
          checkoutId,
          listingId,
          subtotal: Number(pricing.subtotal),
          serviceFee: Number(pricing.serviceFee),
          total: Number(pricing.total),
        };
        return inputRequired({
          inputRequests: {
            approval: inputRequired.elicit({
              message:
                `Your agent wants to buy listing ${listingId} for $${quoted.total.toFixed(2)} all-in ` +
                `($${quoted.subtotal.toFixed(2)} + $${quoted.serviceFee.toFixed(2)} service fee). ` +
                `Approve this purchase?`,
              requestedSchema: approvalSchema,
            }),
          },
          requestState: await quoteState.mint(quoted),
        });
      }

      // Round 2: the answer applies to the quoted checkout and nothing else.
      const answer = acceptedContent(ctx.mcpReq.inputResponses, "approval", approvalSchema);
      if (quote.listingId !== listingId || !answer?.approve) {
        await cancelCheckout(quote.checkoutId); // don't leave the seat held
        return asText({ outcome: "DECLINED", message: "The customer did not approve this purchase." });
      }

      // Approved: record the human's consent as a real approval artifact for exactly the
      // quoted amounts, then complete that checkout. Completing it again returns the same
      // order, so a replayed approval cannot buy twice. (Demo shortcut: this server holds
      // the human's login to record the approval; production records it at the merchant.)
      const proposal = await userPost(token, "/api/v1/agent-approvals", {
        agentId: AGENT_ID,
        mandateId: mandate.mandateId,
        proposedOrderSnapshot: `listing ${listingId} via elicitation-approved purchase`,
        agentRationale: "Customer approved via host-UI elicitation",
        subtotal: quote.subtotal,
        serviceFee: quote.serviceFee,
        total: quote.total,
      });
      const { approvalId } = await proposal.json();
      await userPost(token, `/api/v1/agent-approvals/${approvalId}/approve`, {});

      const completion = await acpPost(`/acp/v1/checkout/${quote.checkoutId}/complete`, {
        agentId: AGENT_ID,
        mandateId: mandate.mandateId,
        approvalId,
      });
      if (!completion.ok) await cancelCheckout(quote.checkoutId);
      return asText(await completion.json());
    },
  );

  return server;
});
