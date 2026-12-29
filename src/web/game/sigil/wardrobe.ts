import type { BeingState, RoleClass } from "./types.ts"

// Garments sit behind the native portrait. The clasp and the turned edge of the
// collar pass in front of the neck. Each dye has a shadow, fold and lit edge.
const dyes = [
  ["581217", "b31a1c", "f03228"],
  ["202539", "465373", "899cb9"],
  ["123134", "245957", "70a499"],
  ["492824", "95503b", "ed9d65"],
  ["302338", "644765", "ad859e"],
  ["33242b", "79403e", "ce7562"],
  ["162a42", "2e577e", "709dcc"],
  ["242734", "545d74", "b6c2d8"],
] as const

// One side of each mantle. Points are on a 128-cell grid and mirrored about x=64.
const shoulders = [
  ["M1 115L10 94L27 85L45 101L32 113Z", "M2 113L12 95L27 87L16 99Z"],
  ["M6 118L15 98L8 77L31 88L48 107Z", "M10 80L31 90L16 89L18 99Z"],
  ["M2 113L6 97L18 89L36 93L46 111L17 106Z", "M5 108L8 97L18 91L33 93L17 94Z"],
  ["M1 111L11 99L6 96L24 83L35 92L41 109L16 114L23 106Z", "M9 96L24 85L29 90L22 89Z"],
  ["M3 121L17 90L25 86L40 97L46 109L15 112Z", "M8 111L18 91L25 88L22 94Z"],
  ["M4 117L12 94L5 85L27 87L44 107L22 104Z", "M7 86L25 88L32 95L20 91L13 95Z"],
] as const

// The badge cut into the clasp still identifies the wearer's class.
const crest: Record<RoleClass, string> = {
  smith: "M59 113H69V116H65V122H63V116H59Z",
  mason: "M59 113H69V121H66V116H62V121H59Z",
  scout: "M59 119L64 112L69 119L64 117Z",
  warden: "M60 113H68V118L64 122L60 118Z",
  healer: "M63 112H65V115H68V118H65V121H63V118H60V115H63Z",
  seer: "M58 117L64 113L70 117L64 120ZM62 117L64 119L66 117L64 115Z",
}

const path = (color: string, d: string) => `<path fill="#${color}" d="${d}"/>`
const pair = (s: string) => s + `<g transform="translate(128 0) scale(-1 1)">${s}</g>`

export function dress(role: RoleClass, seed: number, level: number, state: BeingState) {
  const [dark, cloth, light] = dyes[seed % dyes.length]!
  const [plate, bevel] = shoulders[Math.floor(seed / dyes.length) % shoulders.length]!
  const metal = ["49526b", "7c8196", "78534c", "414559"][seed >>> 10 & 3]!
  const rim = state === "resting" ? "777d90" : ["bdc8db", "dda88a", "acb3cc", "8b94a9"][seed >>> 15 & 3]!
  const ink = "0d0e17"
  const red = state === "resting" ? "723039" : state === "fighting" ? "ff4935" : "c51c21"
  const flare = state === "won" ? "fff8eb" : state === "resting" ? "8792ab" : "ff7960"

  // Glints and shoulder fins mark victory and the upper tiers even at list size.
  let back = ""
  if (state === "fighting") {
    back += path("63151b", "M64 3L87 8L109 25L120 51V75L108 96L64 114L20 96L8 75V51L19 25L41 8Z")
    back += pair(path(red, "M8 75V51L19 25L41 8L28 22L16 45ZM15 29L9 35L2 52Z"))
  }
  if (state === "won") {
    back += pair(path("fff8eb", "M9 35L17 32L20 21L23 32L31 35L23 37L20 47L17 37ZM24 14L28 13L29 8L30 13L34 14L30 15L29 19L28 15Z"))
  }
  if (level >= 20) {
    back += pair(path(metal, "M21 99L1 47L21 65L17 47L40 76L43 104Z") +
      path(rim, "M2 50L20 67L12 65L23 91ZM18 49L37 75L24 64Z") +
      path(red, "M9 62L31 79L25 91Z"))
  }

  back += path(ink, "M1 120L9 95L28 86L23 69L48 78H80L105 69L100 86L119 95L127 120L104 115L75 126H53L24 115Z")
  back += pair(path(dark, "M6 116L14 96L47 77H64V127L35 116L26 119L29 112Z") +
    path(cloth, "M12 111L27 91L48 88L64 117V125L35 112L26 116L33 105Z") +
    path(metal, plate) + path(rim, bevel) +
    path("262838", "M14 108L27 98L50 111L35 107L23 111L29 104Z") +
    path(light, "M19 114L30 106L50 117L31 110Z") +
    path(ink, "M20 68L52 79L64 100V122L34 106Z") +
    path(dark, "M23 72L47 81L64 100V117L37 105Z") +
    path(cloth, "M23 72L34 81L40 99L59 112L37 103Z") +
    path(light, "M22 70L34 80L40 101L30 81Z"))
  if (level >= 10) {
    back += pair(path("bdc8db", "M4 97L19 78L28 86L17 86ZM6 103L16 94L23 93Z") +
      path(red, "M8 93L18 81L23 84L17 84Z"))
  }

  let front = pair(path(ink, "M31 94L64 109V121L40 108Z") +
    path(level >= 5 ? rim : metal, "M33 96L64 110V116L41 107Z") +
    path(dark, "M40 102L64 113V115Z"))
  front += path(ink, "M53 115L64 104L75 115L64 128Z")
  front += path(level >= 5 ? red : metal, "M55 115L64 106L73 115L64 126Z")
  front += path(level >= 5 ? flare : rim, "M56 115L64 106L70 112L64 109Z")
  front += path(level >= 5 ? "fff8eb" : "bdc8db", crest[role])
  return { back, front }
}
