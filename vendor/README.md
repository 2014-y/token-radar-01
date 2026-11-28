# vendor/

This directory is reserved for the make.fun kit file **`makefun-board.ts`**.

## What goes here

Copy `vendor/makefun-board.ts` **verbatim from the make.fun kit** into this
directory. Do not edit it, do not rewrite it, do not substitute a reimplementation.

- The file is the competition's own board generator: it reads the sealed
  DefiLlama snapshot, produces `board.json` and `dossier.json` in the format the
  grader expects, and is part of the entry the checks validate.
- This repository's `board.json` / `dossier.json` / `dashboard/` were produced by
  `main.ts` from the **public** DefiLlama API instead (the build did not use the
  kit). When the kit file is in place, it regenerates the dossier its own way;
  that is expected and correct.

## Why it is not here already

The build agent that wrote this entry does not download or run the make.fun kit,
so the file could not be copied by it. The entrant copies it in before submitting.

## Checklist

- [ ] `vendor/makefun-board.ts` copied verbatim from the kit, unmodified.
- [ ] Nothing else added to `vendor/` that the kit did not ship.
