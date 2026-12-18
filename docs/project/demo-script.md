# Demo video script (about 90 seconds, English)

One mp3 per scene, named `01.mp3` … `06.mp3`. Read slowly; the screen follows the voice.
Short pauses between sentences are fine: the picture is timed to each file's length.

**01 · The problem** (YieldBlox, home page)
> In February 2026, a Blend pool on Stellar lost about ten million dollars. Blend had no bug. The pool trusted a price that someone could push up. AegisFi makes that kind of attack stop paying.

**02 · What AegisFi is** (home page, how it works)
> AegisFi is a safety layer for tokenized real-world assets used as collateral in Blend v2 pools. Off chain, it analyzes the token and recommends parameters. On chain, an adapter sits between the price source and the pool and caps what any price can lend.

**03 · Analyze** (workbench, step 1, YieldBlox demo)
> In the workbench, you pick a token. The analyzer reads the issuer, the order books and the price source, and gives a risk card. Here, the saved YieldBlox case.

**04 · Parameters** (step 2)
> The risk engine proposes the collateral factor, the supply cap and the adapter limits, each with a reason. Everything is shown in plain units, and you can change any value.

**05 · Stress test** (step 3)
> The stress test replays the attack. Without AegisFi, the borrow is about eleven million dollars. With the adapter, it stays under the cap, because borrowing is bounded by supply cap times price ceiling times collateral factor.

**06 · Live on testnet** (step 4 and the inspect panel)
> The guarded pool is live on Stellar testnet. You can inspect every contract and the adapter's current price, no wallet needed. AegisFi: the price can lie, the loss cannot grow.
