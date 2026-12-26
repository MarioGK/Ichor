import type { RoleClass } from "./types.ts"

// Each tile is a row of palette indices per line, '.' leaves lower layers visible.
// 1–3 heraldry, 4 trim, 5 ink, 6 eye light, 7 glint, 8–9 dyed cloth.
// Paired pieces are drawn on the left, then mirrored across the centre seam.
const boots = ["122/.23", ".21/321", "142/221", "122/342", "821/981", ".81/831"]
const cloaks = [
  "11188/18888/18888/19888/89188/91",
  "11188/11888/18888/18889/19999",
  "11111/11181/11881/11881/.1891/..91",
  "11888/11888/11888/18888/18888/184/14",
  "11111/11111/11181/11891/18911/91",
  "11188/11888/18888/18888/89888/9.9",
]
const shoulders = [
  ".3332/32221/21111/.884/.941",
  "3/23/12322/13331/.824/.941",
  "..99/.9889/98881/81111/.441",
  "4.4/24232/12221/.1211/.982/.881",
  ".933/98221/83221/.1111/.344",
  "..43/.4232/42221/41111/.844",
]
const tunics = [
  "888888/998899/189981/118811",
  "322223/132231/213312/821128",
  "188881/198891/198891/198891",
  "222222/333333/122221/133331",
  "988881/198882/219882/221981",
  "333333/822228/898898/818818",
  "288882/228822/322223/132231",
  "188881/118811/128821/138831",
]
// Bucklers, pointed shields, books, lantern, gauntlet, flask and a banner.
const offhands = [
  ".333./32221/32621/12221/.111",
  "44444/42221/42321/42321/.121/..4",
  ".9441/.9881/.9884/.9881/.9441/.7731",
  "..4/.414/41114/46764/46664/11111/.444",
  "...../..333/.3221/.4231/.221",
  "..44/..77/.7113/71883/19981/.111",
  "43333/41232/41232/41.12/4...2/4/4/4",
  ".3333/38881/38981/38981/.181/..9",
]
// Tool heads share a haft at x=20, relative column 3, below row 4.
const tools: Record<RoleClass, string[]> = {
  smith: ["..4/333333/321122/221122/11.4.1", "...3/..3333/.32221/11.221/...4", "...4/443344/433224/422114/...4"],
  mason: ["...4/.33333/321412/1..4", "..3333/..3221/..3221/...21/...4", "..44/.33332/321411/1..4"],
  scout: ["....7/...73/...32/..332/..321/..32/.44444", "...4/...4/..343/..242/.2.4.2/1..4.1", "....33/...31/..321/..32/..32/.4444"],
  warden: ["...7/..732/..332/..321/..321/..321/..321/.44444", "...7/..733/.33221/..321/...4", ".4...4/.34.43/.32423/..222/...4"],
  healer: ["...4/..474/.47774/..474/...4", "...7/..363/.36663/..333/...4", "..4.4/.3.7.3/.36663/..323/...4"],
  seer: ["..333/.32/.3.7/.32/..333", "...6/..939/.93739/..939/...4", ".3...3/.32.23/..363/..232/...4"],
}

const dyes = ["922039 f84958", "4b4572 988de6", "285773 4bceb6", "7f4834 f7be59", "3b465e 9ebccf", "75335e e37db5", "275581 61adff", "63243a c96751"]

/** Mixed-radix indices keep the pieces independent. A saved face may have many wearers. */
export function dress(cells: Uint8Array, role: RoleClass, seed: number, level: number) {
  function pick(tiles: string[]) {
    const tile = tiles[seed % tiles.length]!
    seed = Math.floor(seed / tiles.length)
    return tile
  }
  function stamp(x: number, y: number, tile: string, mirror = false) {
    for (const row of tile.split("/")) {
      for (let i = 0; i < row.length; i++) {
        const ink = Number(row[i])
        if (!ink) continue
        cells[y * 24 + x + i] = ink
        if (mirror) cells[y * 24 + 23 - x - i] = ink
      }
      y++
    }
  }
  // Collar and belt backing join a narrow mask or a short cloak to the body.
  stamp(8, 14, "11111111/12222221")
  stamp(7, 20, "1111111111")
  stamp(8, 21, pick(boots), true)
  stamp(4, 15, pick(cloaks), true)
  stamp(9, 16, pick(tunics))
  stamp(4, 14, pick(shoulders), true)
  stamp(9, 20, level >= 5 ? "336633" : "116611")
  if (level >= 10) {
    stamp(5, 13, "6/4/4", true)
    stamp(8, 20, "4", true)
  }
  if (level >= 20) stamp(3, 11, "3/32/32/31/3", true)
  stamp(1, 14, pick(offhands))
  stamp(20, 10, "4/4/4/4/4/4/4/4/4/4/4/4")
  stamp(17, 7, pick(tools[role]))
  stamp(18, 18, "1332/1221")
  return pick(dyes).split(" ")
}
