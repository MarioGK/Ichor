import { strict as assert } from "node:assert"
import { growth, realmScale, savedRealmStyle, saveRealmStyle } from "../../src/web/atlas/growth.ts"
import type { City, WorldModel } from "../../src/web/atlas/cities.ts"

const city = (name: string, delivered: number, stage: City["stage"]): City => ({
  id: "city:" + name, key: name, name, delivered, stage, slot: 0, founder: "leader",
  tone: "calm", running: 0, waiting: 0, needs: 0, leaders: [], quests: [], parties: [], holds: [],
})
const world: WorldModel = {
  journeys: new Map(),
  cities: [city("Interface", 5, 3), city("Database", 20, 5)],
  citadel: {
    name: "Citadel", tone: "calm", running: 0, waiting: 0, needs: 0, delivered: 100,
    stuck: 0, quests: [], wishes: [], holds: [],
  },
}
const forDeliveries = (delivered: number) => growth({
  ...world, citadel: { ...world.citadel, delivered },
}, { id: "a" })

for (const [deliveries, expectedLevel, next] of [
  [0, 1, 5], [4, 1, 5], [5, 2, 15], [15, 3, 30], [99, 5, 100],
  [100, 6, 150], [149, 6, 150], [150, 7, 200], [450, 13, 500],
] as const) {
  const result = forDeliveries(deliveries)
  assert.equal(result.level, expectedLevel)
  assert.equal(result.delivered, deliveries)
  assert.equal(result.nextAt, next)
}
assert.equal(forDeliveries(0).unlocked.length, 2)
assert.equal(forDeliveries(5).unlocked.length, 3)
assert.equal(forDeliveries(15).unlocked.length, 4)
assert.equal(forDeliveries(100).specialty, "Database")
assert.deepEqual(forDeliveries(100).cityLevels.map(city => [city.level, city.nextAt]), [[3, 10], [5, 40]])
for (const [delivered, level, next] of [[39, 5, 40], [40, 6, 60], [80, 8, 100], [201, 14, 220]] as const) {
  const result = growth({ ...world, cities: [city("Database", delivered, 5)] }, { id: "a" })
  assert.equal(result.cityLevels[0]?.level, level)
  assert.equal(result.cityLevels[0]?.nextAt, next)
}
assert.equal(realmScale(0) ** 2, 4)
assert.equal(realmScale(120), 2.5)
assert.ok(realmScale(450) > realmScale(150) && realmScale(150) > realmScale(120))
assert.equal(forDeliveries(9).nextFortAt, 10)
assert.equal(forDeliveries(10).nextFortAt, 16)
assert.equal(forDeliveries(199).nextFortAt, 200)
assert.equal(forDeliveries(200).nextFortAt, undefined)
assert.equal(forDeliveries(200).nextAt, 250)
assert.notEqual(growth(world, { id: "a" }).style, growth(world, { id: "b" }).style)
saveRealmStyle("a", "frost")
assert.equal(savedRealmStyle("a"), "frost")
assert.equal(savedRealmStyle("b"), undefined)
console.log("Atlas growth uses total deliveries, ranks real city specialties, unlocks appearances, and grows past 100 deliveries. Preferences stay per project.")
