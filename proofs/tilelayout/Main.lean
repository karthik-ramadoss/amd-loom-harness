import TileLayout

open TileLayout

private def parseNat (s : String) : Except String Nat :=
  match s.toNat? with
  | some n => .ok n
  | none => .error s!"bad nat: {s}"

private def parseOptNat (s : String) : Except String (Option Nat) :=
  if s == "-" then .ok none else (· |> some) <$> parseNat s

private def parseBool (s : String) : Except String Bool :=
  match s with
  | "0" => .ok false
  | "1" => .ok true
  | _ => .error s!"bad bool: {s}"

private def parseProv (ws : Array String) (i : Nat) : Except String Prov := do
  return { wg := ← parseNat ws[i]!, wave := ← parseNat ws[i+1]!, lane := ← parseNat ws[i+2]!,
           iter := ← parseNat ws[i+3]!, elem := ← parseNat ws[i+4]! }

private def parseCode (ws : Array String) (i : Nat) : Except String CodeSite := do
  return { loByte := ← parseNat ws[i]!, loShift := ← parseNat ws[i+1]!,
           hiByte := ← parseOptNat ws[i+2]!, hiShift := ← parseNat ws[i+3]! }

private def parseScale (ws : Array String) (i : Nat) : Except String ScaleSite := do
  return { dByte := ← parseNat ws[i]!, subKey := ← parseNat ws[i+1]! }

private structure SectionBuf where
  mode     : String := "direct"
  wRows    : Nat := 0
  wCols    : Nat := 0
  scLen    : Nat := 0
  accesses : Array Access := #[]
  wWrites  : Array LdsWWrite := #[]
  scWrites : Array LdsScWrite := #[]
  reads    : Array LdsRead := #[]

private def SectionBuf.toSource (b : SectionBuf) : TileSource :=
  if b.mode == "lds" then
    .lds b.wRows b.wCols b.scLen b.wWrites.toList b.scWrites.toList b.reads.toList
  else
    .direct b.accesses.toList

private def parseFile (txt : String) : Except String TileGridSpec := do
  let mut N := 0; let mut K := 0; let mut TN := 0; let mut TK := 0
  let mut GN := 0; let mut GK := 0; let mut physBuf := 0; let mut maxPhys := 0
  let mut quant : Option QuantKind := none
  let mut cur := "interior"
  let mut sInt : SectionBuf := {}; let mut sTN : SectionBuf := {}
  let mut sTK : SectionBuf := {}; let mut sTNK : SectionBuf := {}
  let upd (name : String) (f : SectionBuf → SectionBuf)
      (a b c d : SectionBuf) : SectionBuf × SectionBuf × SectionBuf × SectionBuf :=
    match name with
    | "interior" => (f a, b, c, d)
    | "tailN"    => (a, f b, c, d)
    | "tailK"    => (a, b, f c, d)
    | _          => (a, b, c, f d)
  for raw in txt.splitOn "\n" do
    let line := raw.trimAscii.toString
    if line.isEmpty || line.startsWith "#" then continue
    let ws := (line.splitOn " ").filter (!·.isEmpty) |>.toArray
    match ws[0]! with
    | "grid" =>
      if ws.size != 9 then throw "grid expects 8 fields"
      N := ← parseNat ws[1]!; K := ← parseNat ws[2]!
      TN := ← parseNat ws[3]!; TK := ← parseNat ws[4]!
      GN := ← parseNat ws[5]!; GK := ← parseNat ws[6]!
      physBuf := ← parseNat ws[7]!; maxPhys := ← parseNat ws[8]!
    | "quant" =>
      match ws[1]! with
      | "q8_interleaved" =>
        quant := some (.q8Interleaved (← parseNat ws[2]!) (← parseNat ws[3]!))
      | "q8_split_scales" =>
        quant := some (.q8SplitScales (← parseNat ws[2]!) (← parseNat ws[3]!) (← parseNat ws[4]!))
      | other => throw s!"unknown quant: {other}"
    | "tile" =>
      cur := ws[1]!
      let mode := ws[2]!
      let (wr, wc, sl) ← if mode == "lds" then
          pure (← parseNat ws[3]!, ← parseNat ws[4]!, ← parseNat ws[5]!)
        else pure (0, 0, 0)
      let (a, b, c, d) := upd cur (fun _ => { mode, wRows := wr, wCols := wc, scLen := sl }) sInt sTN sTK sTNK
      sInt := a; sTN := b; sTK := c; sTNK := d
    | "A" =>
      let acc : Access := { prov := ← parseProv ws 1, outN := ← parseNat ws[6]!, actK := ← parseNat ws[7]!,
                            code := ← parseCode ws 8, scale := ← parseScale ws 12 }
      let (a, b, c, d) := upd cur (fun x => { x with accesses := x.accesses.push acc }) sInt sTN sTK sTNK
      sInt := a; sTN := b; sTK := c; sTNK := d
    | "WW" =>
      let os ← if ws[12]! == "-" then pure none else some <$> parseScale ws 12
      let iz ← parseBool ws[if ws[12]! == "-" then 13 else 14]!
      let ww : LdsWWrite := { prov := ← parseProv ws 1, slotN := ← parseNat ws[6]!, slotK := ← parseNat ws[7]!,
                              code := ← parseCode ws 8, optScale := os, isZero := iz }
      let (a, b, c, d) := upd cur (fun x => { x with wWrites := x.wWrites.push ww }) sInt sTN sTK sTNK
      sInt := a; sTN := b; sTK := c; sTNK := d
    | "SW" =>
      let sw : LdsScWrite := { prov := ← parseProv ws 1, slot := ← parseNat ws[6]!,
                               scale := ← parseScale ws 7, isZero := ← parseBool ws[9]! }
      let (a, b, c, d) := upd cur (fun x => { x with scWrites := x.scWrites.push sw }) sInt sTN sTK sTNK
      sInt := a; sTN := b; sTK := c; sTNK := d
    | "R" =>
      let rd : LdsRead := { prov := ← parseProv ws 1, outN := ← parseNat ws[6]!, actK := ← parseNat ws[7]!,
                            wSlotN := ← parseNat ws[8]!, wSlotK := ← parseNat ws[9]!, scSlot := ← parseOptNat ws[10]! }
      let (a, b, c, d) := upd cur (fun x => { x with reads := x.reads.push rd }) sInt sTN sTK sTNK
      sInt := a; sTN := b; sTK := c; sTNK := d
    | tag => throw s!"unknown record: {tag}"
  let some q := quant | throw "missing quant"
  return { N, K, TN, TK, GN, GK, quant := q, physBufBytes := physBuf, maxPhysByte := maxPhys,
           interior := sInt.toSource, tailN := sTN.toSource, tailK := sTK.toSource, tailNK := sTNK.toSource }

private def fmtProv (p : Prov) : String :=
  s!"wg={p.wg},wave={p.wave},lane={p.lane},iter={p.iter},elem={p.elem}"

private def fmtViolation : Violation → String
  | .invalidTileDim tn tk rp kp => s!"invalidTileDim TN={tn} TK={tk} rowPeriod={rp} kPeriod={kp}"
  | .physOutOfBounds m b => s!"physOutOfBounds maxPhysByte={m} physBufBytes={b}"
  | .outOfBounds p n k N K => s!"outOfBounds ({fmtProv p}) outN={n} actK={k} N={N} K={K}"
  | .swappedLane p n k got exp => s!"swappedLane ({fmtProv p}) outN={n} actK={k} got={repr got} expected={repr exp}"
  | .wrongScale p n k got exp => s!"wrongScale ({fmtProv p}) outN={n} actK={k} got={repr got} expected={repr exp}"
  | .duplicateRead n k p1 p2 => s!"duplicateRead outN={n} actK={k} first=({fmtProv p1}) second=({fmtProv p2})"
  | .droppedTail n k => s!"droppedTail missing=(outN={n}, actK={k})"
  | .ldsConflict kind a b p1 p2 => s!"ldsConflict kind={kind} slot=({a},{b}) first=({fmtProv p1}) second=({fmtProv p2})"
  | .ldsUninit kind p a b => s!"ldsUninit kind={kind} ({fmtProv p}) slot=({a},{b})"

private def printBoundary : IO Unit := do
  IO.println "proved: checkTileGridSpec_sound, tileGrid_sound, valid_implies_exact_dot (BoundsOk, CoverOnce, CodeMatch, ScaleMatch, LDS conflict/init; exact Int dot-sum on full NxK)"
  IO.println "not_proved: Python .loom SSA extractor (extract.py), FP rounding/reassociation order, runtime buffer allocation sizes, non-weight epilogue/activation math, cross-workgroup sync"

def main (args : List String) : IO UInt32 := do
  let [path] := args | do
    IO.eprintln "usage: check_tilelayout <layout.txt>"
    return 2
  let txt ← IO.FS.readFile path
  match parseFile txt with
  | .error e =>
    IO.eprintln s!"parse_error: {e}"
    printBoundary
    return 2
  | .ok spec =>
    match checkTileGridSpec spec with
    | .ok _ =>
      IO.println s!"verdict=ok N={spec.N} K={spec.K} TN={spec.TN} TK={spec.TK} GN={spec.GN} GK={spec.GK}"
      printBoundary
      return 0
    | .error v =>
      IO.println s!"verdict=fail violation={fmtViolation v}"
      printBoundary
      return 1
