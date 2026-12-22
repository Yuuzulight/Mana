# Desktop presence and local usage

The sidebar displays context fill, VRAM and prompt cache hits. Select the rings for details.
Under Settings → General, Show Pet and Show HUD Rings select the floating layers independently.
Rings-Only temporarily forces the rings on and the character off. Disable Companion hides while
chat is open to see the floating window alongside chat. Full click-through also passes HUD clicks
through to the desktop. The sidebar remains interactive.

The desktop reads authenticated /resources/hud once a second while visible and active. Both
windows share hardware probes. VRAM is device-wide memory on the first NVIDIA GPU, not a
per-process estimate. Missing or stale readings display a dash. Reservations are separately
summed from active leases. The profile badge counts concurrent background job leases, excluding
resident models. No additional animation ticker is used.

Context is the latest measured local prompt (fresh plus reused tokens) divided by the model
context limit, using configured capacity until the runtime supplies its slot size. KV hit is
the reused fraction of that prompt. Each timed local completion, including each tool round,
counts once. Session totals track the last 256 active session IDs in memory. Last hour includes
all local workloads in the current and previous 59 minute buckets. Restarting the bot clears both.

Reference prices are illustrative USD per million input tokens. Set
MANA_REFERENCE_INPUT_USD_PER_M (default 1) and MANA_REFERENCE_CACHED_USD_PER_M (default 0.10)
before starting node-bot. Values outside 0–10,000 or non-finite values use the defaults. Cached price is capped at the fresh price. API value applies the
corresponding rate to each token category. KV saved compares that estimate with charging
all inputs at the fresh rate. These figures exclude generation, electricity and hardware costs
and do not represent actual API invoices.

The empty chat artwork is Mana's windows-native-launcher/assets/avatar/idle.png, bundled
unchanged as src/mana-idle.png. The orbit and rings are inline SVG and CSS.
