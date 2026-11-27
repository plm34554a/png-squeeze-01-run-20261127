# png-squeeze-01-run-20261127

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/plm34554a/png-squeeze-01-run-20261127/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/plm34554a/png-squeeze-01-run-20261127/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

**PNG squeezer** — a lossless PNG optimizer for make.fun's "Squeeze screenshots into the smallest PNG, 27 November 2026" bounty ($100 in USDC). One program, `main.ts`, answers a whole set of eight 1280×720 RGBA screenshots in a single run, writing each one back as a much smaller PNG with every pixel (including fully transparent pixels' colours) exactly preserved.

## How it works

1. **Decode** — a general 8-bit, non-interlaced PNG decoder (all colour types) built on Node's `zlib`.
2. **Colour-type reduction, per image** — palette (≤256 distinct RGBA colours, transparent entries first so `tRNS` stays short, tried in frequency order and in luminance order), grey / grey+alpha (when R==G==B everywhere), RGB (when opaque), or RGBA. The smallest representation wins.
3. **Filter search** — no single filter rule wins everywhere, so every variant is compressed for real and the smallest file wins: all five fixed filters, a per-row fewest-distinct-byte-pairs search, and per-row brute force (each row's five filters trialled by zlib against the previous 32 KiB as a dictionary).
4. **DEFLATE** — Node's `zlib` at level 9, with memLevel 8/9 and default/filtered strategies tried on the winner.
5. **Output** — only `IHDR`, `PLTE`, `tRNS`, `IDAT`, `IEND` chunks, bit depth 8, deterministic: no clock, no environment, no randomness, so two runs write identical bytes. Whole-set runtime is ~20 s of the 60 s wall budget.

## Practice results

On the kit's practice set (score out of 1,000,000):

| instance | theme | scale bytes | this entry | points |
|----------|-------|-------------|------------|--------|
| i001 | flat | 13,547 | 12,496 | 718 |
| i002 | rich | 55,063 | 51,852 | 706 |
| i003 | alpha | 107,892 | 106,644 | 674 |
| i004 | grey | 110,521 | 105,605 | 696 |
| i005 | flat | 18,669 | 16,552 | 742 |
| i006 | rich | 185,295 | 178,606 | 691 |
| i007 | alpha | 64,285 | 60,890 | 702 |
| i008 | grey | 26,807 | 24,897 | 714 |

**Total: 705,452** — vs the house baseline (fixed-Paeth 1.0.0) at 420,399 on the same set, and the reference compressor at ~760–790 per instance.

## Run it

```sh
# practice set, Node 22
MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

In the graded sandbox it runs as `node /bot/main.ts`, reading `/input/<id>/image.png` and writing `/output/<id>/image.png`. Node 22 built-in modules only; nothing to install.

## License

MIT — see [LICENSE](LICENSE).
