/** The train: who rides, what the joiner and the Angel are told, and whose fault a finding is. */
import { carsSay, joinAllWhy, pickRiders, riderFaults, rideWhy, TRAIN } from "../../src/train.ts"
import { TURN, turns } from "../../src/turn.ts"

const eq = (a: unknown, b: unknown, what: string) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${what}: expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`) }
const need = (ok: unknown, what: string) => { if (!ok) throw new Error(what) }
const w = (n: number, more = {}) => ({ n, at: n, round: 1, passed: true, ...more })

eq(pickRiders(1, [w(1), w(3), w(2)]), [2, 3], "the oldest first, without the lead")
eq(pickRiders(1, [w(2, { passed: false }), w(3)]), [3], "only what the Angel has passed")
eq(pickRiders(1, [w(2, { noRide: true }), w(3)]), [3], "one that left a train goes alone")
eq(pickRiders(1, Array.from({ length: 9 }, (_, i) => w(i + 2))).length, TRAIN.most, "not too many at once")
eq(pickRiders(1, []), [], "nobody else waits")

eq([...riderFaults(["Quest 14: the button is gone", "The page is white", "quest #27 lost its text", "Quest 99: not here"], [14, 27])], [[14, ["Quest 14: the button is gone"]], [27, ["quest #27 lost its text"]]], "a finding with the number of a rider is the rider's")
eq([...riderFaults(["In quest 14 something"], [14])], [], "only at the beginning")

const cars = [{ n: 14, title: "Questions", wish: "Ask me", built: "You answer in one place." }, { n: 27, title: "List", wish: "A list\nof things" }]
const why = joinAllWhy("main", "ichor/q3", cars)
need(why.includes("0. origin/main") && why.includes("1. Quest 14 (origin/ichor/q14)") && why.includes("2. Quest 27") && why.includes("A list of things") && why.includes("ichor/q3-was"), why)
need(carsSay(cars).includes('"Quest N:"') && carsSay(cars).includes("You answer in one place."), carsSay(cars))
need(rideWhy(3).includes("together with quest 3"), rideWhy(3))

const NOW = 1e9
eq(turns([{ n: 1, at: 1, round: 1, turn: { at: NOW - TURN.most - 1, files: ["a"], with: [2] } }, { n: 3, at: 3, round: 1, clash: { files: ["a"] } }], NOW).end, [], "a train has more time")
eq(turns([{ n: 1, at: 1, round: 1, turn: { at: NOW - TURN.train - 1, files: ["a"], with: [2] } }, { n: 3, at: 3, round: 1, clash: { files: ["a"] } }], NOW).end, [1], "but not for ever")
console.log("All train tests passed.")
