# PNG Squeezer — make.fun bounty entry

[![make.fun](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![Rank](https://make.fun/badge/png-squeeze-01-run-20261127/gentle-walrus-31/png-squeeze-20261127/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![Reward](https://make.fun/badge/png-squeeze-01-run-20261127/gentle-walrus-31/png-squeeze-20261127/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)

A program that squeezes screenshots into the smallest PNG, losslessly.
Entry for the make.fun bounty
[Squeeze screenshots into the smallest PNG, 27 November 2026](https://make.fun/bounty/png-squeeze-01-run-20261127).

## How it works

`main.ts` (Node 22, no dependencies, no network) reads the 8 screenshots
from `/input/<id>/image.png` and writes a smaller, pixel-exact PNG to
`/output/<id>/image.png` for each one, in a single run of well under the
60-second wall.

1. **Colour-type reduction.** Palette (at most 256 colours, three orderings:
   by count, by luminance, first appearance) with PLTE + tRNS; grey (type 0)
   and grey+alpha (type 4); RGB (type 2) and RGBA (type 6); a tRNS key when a
   single transparent value fits.
2. **Per-row filter search.** Fixed filters 0–4, minimum-signed-sum, fewest
   distinct byte pairs, and brute force — each row's five filters weighed by
   their real deflate cost with the 32 KiB already written as dictionary.
3. **Deflate.** The winning filtered stream is compressed with several zlib
   level-9 settings (strategies default / filtered / Huffman-only / fixed /
   run-length, memLevel 8 and 9) and the smallest stream wins. Every candidate
   is weighed with its PLTE/tRNS chunk overhead included.

Everything is deterministic: no clock, no randomness, no environment-driven
variation — two runs write the same bytes.

## Run it locally (practice set)

```sh
mkdir -p out
MAKEFUN_INPUT_DIR=kit/practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

## Practice-set score

| Instance | Theme | Scale bytes | This entry | Points |
|----------|-------|-------------|------------|--------|
| i001 | flat | 13,547 | 12,496 | 718 |
| i002 | rich | 55,063 | 51,852 | 706 |
| i003 | alpha | 107,892 | 106,644 | 674 |
| i004 | grey | 110,521 | 105,605 | 696 |
| i005 | flat | 18,669 | 16,553 | 742 |
| i006 | rich | 185,295 | 178,606 | 691 |
| i007 | alpha | 64,285 | 60,890 | 702 |
| i008 | grey | 26,807 | 24,897 | 714 |

**Total: 705,448 / 1,000,000** on the practice set — all 8 instances answered,
well above the house baseline fixed-paeth 1.0.0 (420,399 on the same set).

## License

MIT — see [LICENSE](LICENSE).
