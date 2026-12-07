# Choose a Place's type

**Status**: Approved 2026-12-07 by Tim, with both open questions resolved as recommended: it is called "Type", and there is no plain-pin choice.

**Goal**: Let a person pick a Place's type (Home, School, Work...) separately from its name, so "Grandma's" can still show as a home.

**Tier**: T2. It adds an optional field, `type`, to the `place:{id}` value in the circle Autobase. Keys, the apply rule and every other field stay the same. Old and new builds still sync with each other.

## Background

A user asked for this on 2026-12-07. A circle often has several homes, and people name them "Sam's" or "Grandma's" to tell them apart. Today a Place has no type: the Home, School and other buttons in the new-place sheet only fill in the name, and the icon is guessed from the words in the name (`placeIconFor` in `src/ui/App.jsx`). Typing a name of your own replaces the preset, and a name with no known word shows a plain pin.

The guess still covers many names ("Sam's house" gets the home icon), so it stays as the fallback.

## Scope

**The field.** `place:{id}` values get an optional `type`, one of:

`home`, `work`, `school`, `gym`, `church`, `park`, `friends`, `doctor`, `store`, `restaurant`, `airport`

These are the eight preset buttons plus the three icons the name guess already knows. No `type` means "guess from the name", as today. A value this build does not know (from a later build) is treated as no `type`.

**Worklet (`src/bare.js`).**
- `place:create` takes an optional `type` and refuses one not in the list.
- `place:update` takes an optional `type`. With none given it keeps the Place's current `type`, so a rename never drops it. `type: null` removes it.
- The apply rule does not change. It already stores the whole value, so no check is added there and old and new builds apply exactly the same records.

**UI.**
- New-place sheet: the preset row becomes a Type picker. Tapping a type selects it, and also fills the name only when the name box is empty, so "tap Home, save" still works in two taps. Typing a name no longer clears the type. Tapping the selected type again clears it.
- Edit-place sheet: the same Type picker, which it lacks today.
- Icons: wherever a Place's icon is drawn (`PlaceIcon` and the place list), use `type` first, then the name guess, then the plain pin.

**Circle export and import** (`src/lib/circleExport.js`): `buildExport`, `validateImport` and `planPlaceCopy` carry `type`, so a circle recreated from its config keeps its types. `EXPORT_V` does not change: older builds already ignore fields they do not know.

**Not in scope:** a type badge on map pins (separate TODO item), user-made types, and notifications (they keep using the name).

## Compat

- An old build receiving a Place with `type` stores the whole value and shows the icon guessed from the name, as today.
- An old build that renames or resizes a Place writes the value without `type`, and that write wins. The Place falls back to the name guess until someone on a new build sets the type again. This can't be fixed in old builds, and it loses only the icon. Release notes should say that everyone in a circle should update.
- An old build importing a circle export with `type` ignores it.
- No migration: existing Places have no `type` and look exactly as they do now.

## Verify

- `tests/`: `place:create` and `place:update` accept, keep, clear and refuse `type`; a rename without `type` keeps it; an old-style update without the field drops it (the documented compat case); export, import and `planPlaceCopy` carry it; an unknown value is ignored by the icon lookup.
- `npm run verify`.
- Emulator: make "Grandma's" with type Home, rename it, check the icon stays; set a type on an existing Place from the edit sheet.
- Emulator plus TCL as two peers: a type set on one device shows on the other.

## Rollback

Revert the UI and worklet changes. Places that already have `type` keep it in the Autobase, and older code ignores it, so no data needs cleaning.

## Open questions

1. **What to call it in the app.** Recommended: "Type", above the row of buttons. Alternatives: "Label" (the user's word, but it sounds like the name) or "Icon".
2. **A way to force the plain pin.** If a name guesses wrong (say "Park Street" gets a tree), the person can't turn the guess off. Recommended: leave it out for now. Picking any other type overrides the guess, and the guess has not drawn complaints.
