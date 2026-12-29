// What is chosen in the picker of a commit's parts (pickParts.js), kept pure
// so bun can pin it (ui/test/pickPartsModel.test.js).
//
// A pick holds, for each file and each of its units (a hunk, or a part with
// no lines), the set of chosen line places: the diff's own, counted with the
// unchanged lines, as hut_core::pick takes them. A unit with no lines is
// chosen with the one place 0.

const editsOf = (unit) => {
  if (!unit.lines?.length) return [0];
  return unit.lines.flatMap((l, i) => (l[0] === " " ? [] : [i]));
};

/// `files` as jj_review answers them, or a server from before that knows:
/// [{ path, status }], chosen whole.
export function createPick(files) {
  return files.map((f) => {
    const units = f.units?.length ? f.units : [{ whole: "", lines: [] }];
    return { file: f, lines: !!f.linesPickable, units: units.map((unit) => ({ unit, all: editsOf(unit), on: new Set() })) };
  });
}

const stateOf = (on, all) => (on === 0 ? "none" : on === all ? "all" : "some");
export const unitState = (u) => stateOf(u.on.size, u.all.length);
export function fileState(f) {
  return stateOf(f.units.reduce((n, u) => n + u.on.size, 0), f.units.reduce((n, u) => n + u.all.length, 0));
}

export function setUnit(u, on) {
  u.on = new Set(on ? u.all : []);
}
export function setFile(f, on) {
  for (const u of f.units) setUnit(u, on);
}
export function setLine(u, line, on) {
  if (on) u.on.add(line);
  else u.on.delete(line);
}

/// Whether the choice can be applied: { ok, why }.
export function verdict(pick) {
  const states = pick.map(fileState);
  if (states.every((s) => s === "none")) return { ok: false, why: "Choose something first" };
  if (states.every((s) => s === "all")) return { ok: false, why: "That is everything in this commit: leave something behind" };
  return { ok: true, why: "" };
}

/// The chosen parts as `picks` of a split or a move.
export function toPicks(pick) {
  return pick.flatMap((f) => {
    const state = fileState(f);
    if (state === "none") return [];
    if (state === "all") return [{ path: f.file.path }];
    const units = f.units.flatMap((u, unit) => {
      if (!u.on.size) return [];
      return [u.on.size === u.all.length ? { unit } : { unit, lines: [...u.on].sort((a, b) => a - b) }];
    });
    return [{ path: f.file.path, units }];
  });
}

/// "2 files, 5 lines": what is chosen, in a line.
export function pickText(pick) {
  const files = pick.filter((f) => fileState(f) !== "none");
  if (!files.length) return "Nothing chosen";
  const lines = files.reduce((n, f) => n + f.units.reduce((m, u) => m + (u.unit.lines?.length ? u.on.size : 0), 0), 0);
  const say = (n, one) => `${n} ${one}${n === 1 ? "" : "s"}`;
  return [say(files.length, "file"), lines ? say(lines, "line") : null].filter(Boolean).join(", ");
}
