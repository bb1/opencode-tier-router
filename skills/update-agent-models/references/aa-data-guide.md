# AA data guide — artificialanalysis.ai mechanics

Tested 2026-12-14. The site changes; when a recipe returns empty, use Drift
recovery (section 7) and report the drift instead of guessing.

## 1. URL patterns

- Family page: `https://artificialanalysis.ai/models/<family-slug>` — e.g.
  `/models/gpt-6-3-astra`, `/models/gpt-6-luna`, `/models/claude-fable-5-2`.
  Carries effort levels, per-effort Intelligence Index scores (FAQ +
  Further-details table), and the top variant's cost per task.
- Shareable comparison chart: `https://artificialanalysis.ai/models?models=<slug,slug,...>`
  — renders the Intelligence vs Cost-per-Task Pareto chart for those models.
  This is the link format the recommendation output uses.
- Comparison pages: `https://artificialanalysis.ai/models/comparisons/<a>-vs-<b>`
  — per-variant rows including "Cost per Task USD" for each effort level. The
  source for per-effort costs.
- All releases: `/models/releases` — families grouped, with model counts and
  highest intelligence.

## 2. Slug conventions

- The base slug IS the max variant: `gpt-6-luna` is "GPT-6 Luna (Max)".
- Effort suffixes: `-xhigh`, `-high`, `-medium`, `-low`.
- Family-specific levels exist: `-persistent` (GPT-6.3 Astra), `-non-reasoning`
  (GPT-6 Luna). Enumerate from the page; never assume a family's levels.
- AA slugs use dashes; opencode model strings use dots and `#variant`:
  AA `gpt-6-3-astra-medium` ↔ opencode `openai/gpt-6.3-astra#medium`.

## 3. Extraction recipe (tested 2026-12-14)

```bash
curl -s 'https://artificialanalysis.ai/models/gpt-6-3-astra' -o /tmp/aa-family.html
python3 - <<'EOF'
import re
html = open('/tmp/aa-family.html', encoding='utf-8', errors='replace').read()
pat = re.compile(r'\{\\"id\\":\\"[0-9a-f-]+\\",\\"slug\\":\\"([^\\"]+)\\",\\"name\\":\\"([^\\"]+)\\",\\"shortName\\":\\"([^\\"]+)\\",\\"suffix\\":\\"([^\\"]*)\\".*?\\"effort\\":\{\\"slug\\":\\"([^\\"]+)\\"', re.S)
seen = {}
for m in pat.finditer(html):
    slug, name, short, suffix, effort = m.groups()
    if slug.startswith('gpt-6-3-astra'):   # <- family prefix
        seen.setdefault(slug, (name, effort))
for slug, (name, effort) in sorted(seen.items()):
    print(f'{slug:28s} -> {name:32s} effort={effort}')
EOF
```

Output: one line per effort variant — AA slug, display name, effort. Change the
family prefix per lookup.

## 4. Score fallback (FAQ prose)

Every family page carries an FAQ sentence enumerating all levels and scores,
e.g.: "GPT-6.3 Astra has 6 effort levels: persistent, max, xhigh, high, medium,
and low. GPT-6.3 Astra scores 63 (persistent), 64 (max), 62 (xhigh), 61 (high),
57 (medium), and 43 (low) on the Artificial Analysis Intelligence Index."
More robust than JSON parsing when field order drifts; the Further-details table
on the same page is a third source.

## 5. Where cost-per-task lives

- Family page summary: the TOP VARIANT's cost per Intelligence Index task only
  (e.g. Astra max: $6.13). Label it as such.
- Comparison pages: per-variant "Cost per Task USD" rows — the source for
  per-effort costs.
- User-supplied figures: primary sources; record them as user-supplied.
- Every cost figure in an output carries its source or is flagged as an
  estimate. Chart-eyeballed costs are not figures (2026-12-14: chart estimate
  $0.2, sourced actual $1.01).

## 6. Families as of 2026-12-14 (stale-prone — verify live every run)

| Family | Released | Effort levels | Notes |
|---|---|---|---|
| GPT-6.3 Astra | Dec 2026 | persistent, max, xhigh, high, medium, low | top model band (~64 at max) |
| GPT-6.2 Sol | Nov 2026 | max, xhigh, high, medium, low | |
| GPT-6.1 Terra | — | 6 levels | |
| GPT-6 Luna | Sep 2026 | max, xhigh, high, medium, low, non-reasoning | cheap tier |
| GPT-5.6 Luna | Jul 2026 | 6 levels | |
| Claude Fable 5.2 / Opus 5.5 / Sonnet 5.5 / Haiku 5.5 | — | per family | via claude-agent provider |

This table is a discovery starting point only. The opencode catalog also
carries `-fast` variants of OpenAI families; check `opencode models`.

## 6b. Claude families: per-effort scores (tested 2026-12-16)

Claude family pages carry no FAQ sentence, and the section 3 recipe finds
only the top variant. The per-effort scores are in the "Further details"
table. Fetch the page with `curl -sL -A 'Mozilla/5.0'`, strip the tags,
collapse whitespace, take the 2500 characters after "Further details", and
match rows of the form `(<Effort>, ...) Anthropic <score> - <context> $<price>`.

- Output per row: effort, Intelligence Index, price. The price column repeats
  the TOP variant's cost on every row; it is not per-effort. Label it so.
- Sample, 2026-12-16 (re-fetch every run): Fable 5.2 low 54, medium 56, high 62,
  xhigh 62, max 65; Opus 5.5 low 35, medium 48, high 52, xhigh 58, max 59;
  Sonnet 5.5 low 26, medium 31, high 41, xhigh 50, max 55; Haiku 5.5 low 19,
  medium 25, high 30, xhigh 35, max 37.
- Check every Claude `#variant` named in a tier against this table. For
  example `sonnet#medium` scores 31, close to local Qwen4 (about 25).

## 7. Drift recovery

If a recipe returns empty:

1. Search the page for `initialModels` — the selector JSON lives there; field
   order may have changed. Adjust the pattern.
2. Search for `"effort"` or `"slug"` near the family name.
3. Fall back to the FAQ prose (section 4) and the Further-details table.
4. If all fail: report the drift — what you could and could not extract — and
   never guess scores, slugs, or costs.