# Brand Guidelines: strongsuit

## Identity

**Name:** strongsuit (lowercase in prose, uppercase in the metal wordmark). Binary: `suit`. Repository: https://github.com/xooxoxxo/strongsuit. Not Anthropic-affiliated; it is an independent open-source CLI.

## Tagline Hierarchy

**6 words:** Named skill sets for Claude Code.

**20 words:** Dress your agent for the occasion. Skills, MCP servers, plugins, and hooks kept as named, atomically-switchable suits.

**60 words:** Named skill sets for Claude Code. One command dresses your agent for the task. Everything is reversible; nothing is deleted. Remote suits go through a review pipeline where every component is shown and approved before it touches your machine.

## Boilerplate Paragraph

strongsuit turns Claude Code customization into named, atomically-switchable **suits** — bundles of skills, MCP servers, plugins, hooks, CLAUDE.md fragments, agents, commands, and rules. One command dresses your agent for a task; switching is instant and reversible. The library keeps everything you own, forever. Remote suits go through a review pipeline where every component is shown and individually approved before any bytes land on your machine. `suit run` launches one session in a suit with zero global mutation. 348 tests, measured per-session isolation, 30+ mutation-tested safety guards, MIT licensed.

## Voice and Metaphor

**Metaphor:** closet (the library), tailor (edit suits), wear (activate). `up` = your default outfit (global activation). `run` = one meeting (per-session launch).

**The one pun:** "tailor" as both command name and fashion meaning. Do not pile on wardrobe humor; it is off-brand.

**On-brand examples:**
- "Switch suits, then start a fresh session."
- "The library keeps everything you own, forever."
- "A suit names the subset a task needs."

**Off-brand examples:**
- "Suit up for success!" (cheerleading)
- "Time to dress to impress." (pun overload)
- "Your wardrobe of agent superpowers." (hyperbole)

## Voice Do/Don't Table

| Do | Don't |
|---|---|
| State limits plainly and early ("token figures are estimates") | Use words like "automatic," "intelligent," or "magic" |
| Say measured or cited facts ("348 tests on 5 CI legs") | Invent users, testimonials, benchmarks, or download counts |
| Use active voice and short sentences (max 20 words) | Write in corporate polish; sound like a person |
| Assume the reader is a power user and direct | Explain what "tokens" are; assume knowledge |
| Acknowledge tradeoffs ("skills are additive, not exclusive") | Paper over limits with reassurance |
| Cite sources ("docs/session-isolation.md" for measured probes) | Make claims without proof; say "verified" without evidence |

## Positioning Against Competitors

Claude Code's own `/skills` panel lets users toggle skills one at a time. Existing dormant tools (e.g., andydbc/skillset) handle skills only, never MCP or hooks, and lack a review pipeline. strongsuit fills the gap: named groups (suits), atomic switching, full component scope, content-pinned review, and per-session isolation measured and documented. Say this plainly without dunking; the value speaks.

## Palette and Type

The site uses near-black (#0d0c0a) with cream headings (#efe9db), warm grey body
text (#b5b0a3) and gold accents (#e0a82e). The review tag uses cream paper
(#f3ecdc). Blue belongs to the gem at the collar.

- Space Grotesk sets the lowercase name, headings and buttons.
- Ubuntu Sans sets body copy.
- Space Mono sets commands and labels.

## Logo and Asset Usage

The chrome jacket has gold-edged lapels and a round blue gem. The full logo pairs
it with custom rounded letters, silver for STRONG and gold for SUIT. Use the full
logo on a dark background. At small sizes, use the simplified jacket.

| File | Use |
|---|---|
| `assets/logo.png` and `assets/strongsuit-logo.png` | Transparent full logo on 900 × 600 and 1536 × 1024 canvases |
| `website/public/site-header.svg` | Small jacket and lowercase cream and gold name in the landing page header |
| `website/public/logo.png` | Small jacket beside the docs title |
| `website/public/favicon.svg` and `website/public/favicon.ico` | Browser tab icons |
| `website/public/apple-touch-icon.png` | 180 × 180 home screen icon |
| `website/public/og.png` | 1200 × 630 share card for the site and docs |
| `assets/brand/og.png` and `assets/brand/og-docs.png` | Separate brand and docs cards for sharing |
| `assets/brand/readme-banner.png` | README banner |
| `assets/brand/social-avatar.png` and `assets/brand/x-header.png` | Profile image and header |

The screenshots and switching demo live in `assets/shots/`.

## Claim Guard (Binding)

Never claim or invent:
- User counts, download numbers, or adoption metrics.
- Testimonials or endorsements.
- Automatic detection or implicit switching (it is manual by design).
- Benchmarks or performance comparisons.
- Affiliate, endorsement, or partnership with Anthropic.

Always state these limits up front:
- Per-session skills are **additive** (layered on ambient set, not exclusive).
- Bare `claude --resume` bypasses MCP isolation (MCP is not sticky; skills are).
- Token figures are **estimates** (bytes ÷ 4, for comparing skills, not measurements).
- Review guards the remote boundary (local content activates without review).

Real, citable facts on hand:
- 348 tests on 5 CI legs.
- 30+ named killed mutants (mutation testing of every safety guard).
- Measured per-session isolation probes (docs/session-isolation.md with method and dates).
- Content-pinned sha256 review (approval attaches to content, not names).
- Prior art (andydbc/skillset) is dormant and skills-only.
