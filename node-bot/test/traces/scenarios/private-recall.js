// Private facts reach the prompt in private scope and stay out of it in
// public (stream-safe) scope -- matched, pinned and listed alike -- while a
// fact marked public comes up either way.
const asUser = { origin: { kind: "user_stated" }, source: "human" };

module.exports = {
  description: "Private recall: private facts recalled when private, withheld when stream-safe; public facts always",
  async run(world) {
    const { store, gate } = world;
    store.rememberFact({ key: "sister", text: "Her sister Aiko is recovering from surgery.", ...asUser });
    store.rememberFact({ key: "home city", text: "Lives in Osaka.", ...asUser });
    store.setFactPinned("home city", true);
    store.rememberFact({ key: "favourite game", text: "Favourite game is Celeste.", visibility: "public", ...asUser });
    world.record("remembered three facts", {
      visibility: Object.fromEntries(store.listFacts().map((f) => [f.key, f.visibility])),
      gate: world.gateState(),
    });

    world.tick(60_000);
    world.record("private scope: asks about her sister", {
      gate: world.gateState(),
      prompt: await world.promptFor("chat", "How is my sister doing after the surgery?"),
    });

    gate.setMode("public");
    world.tick(60_000);
    world.record("stream-safe switched on: same question", {
      gate: world.gateState(),
      prompt: await world.promptFor("chat", "How is my sister doing after the surgery?"),
    });
    world.record("stream-safe: asks about the public fact", {
      prompt: await world.promptFor("chat", "Which game is my favourite game again?"),
    });

    gate.setMode("auto");
    world.tick(60_000);
    world.record("back to auto with nothing capturing: private again", {
      gate: world.gateState(),
      prompt: await world.promptFor("chat", "How is my sister doing after the surgery?"),
    });
  },
};
