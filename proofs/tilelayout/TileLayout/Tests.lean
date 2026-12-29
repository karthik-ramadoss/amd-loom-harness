import TileLayout

namespace TileLayout.Tests

private def q8 : QuantKind := .q8Interleaved 34 0
private def p0 (k : Nat) : Prov := { wg := 0, wave := 0, lane := k, iter := 0, elem := 0 }

private def mkRow (n m : Nat) : List Access :=
  (List.range m).map fun k =>
    { prov := p0 k, outN := n, actK := k, code := q8.refCode n k, scale := q8.refScale n k }

private def validTile : List Access := mkRow 0 4 ++ mkRow 1 4

-- Valid 2x4 Q8_0 tile passes kernel-reduced check and implies ValidTileLayout.
theorem test_valid_tile : checkTileLayout 2 4 q8 validTile = .ok () := by rfl

theorem test_valid_implies_layout : ValidTileLayout 2 4 q8 validTile :=
  checkTileLayout_sound test_valid_tile

-- Swapped lane: lane 0 reads lane 1's code byte.
private def badSwap : List Access :=
  match validTile with
  | a :: rest => { a with code := q8.refCode 0 1 } :: rest
  | [] => []

theorem test_catches_swapped_lane :
    checkTileLayout 2 4 q8 badSwap =
      .error (.swappedLane (p0 0) 0 0 (q8.refCode 0 1) (q8.refCode 0 0)) := by rfl

-- Wrong scale: row 1 uses row 0's scale.
private def badScale : List Access :=
  mkRow 0 4 ++ (mkRow 1 4).map fun a => if a.actK == 0 then { a with scale := q8.refScale 0 0 } else a

theorem test_catches_wrong_scale :
    checkTileLayout 2 4 q8 badScale =
      .error (.wrongScale (p0 0) 1 0 (q8.refScale 0 0) (q8.refScale 1 0)) := by rfl

-- Dropped tail: missing final element (1, 3).
private def badTail : List Access := validTile.filter fun a => !(a.outN == 1 && a.actK == 3)

theorem test_catches_dropped_tail :
    checkTileLayout 2 4 q8 badTail = .error (.droppedTail 1 3) := by rfl

-- Duplicate read: (0, 0) accumulated twice.
private def badDup : List Access :=
  match validTile with
  | a :: rest => a :: { a with prov := p0 99 } :: rest
  | [] => []

theorem test_catches_duplicate :
    checkTileLayout 2 4 q8 badDup = .error (.duplicateRead 0 0 (p0 0) (p0 99)) := by rfl

-- Out of bounds: outN = 2 >= N = 2.
private def badOob : List Access :=
  { prov := p0 0, outN := 2, actK := 0, code := q8.refCode 2 0, scale := q8.refScale 2 0 } :: validTile

theorem test_catches_oob :
    checkTileLayout 2 4 q8 badOob = .error (.outOfBounds (p0 0) 2 0 2 4) := by rfl

-- LDS write conflict & uninitialized read checks.
private def ldsConflictSrc : TileSource :=
  .lds 1 1 0
    [ { prov := p0 0, slotN := 0, slotK := 0, code := q8.refCode 0 0, optScale := some (q8.refScale 0 0), isZero := false },
      { prov := p0 8, slotN := 0, slotK := 0, code := q8.refCode 0 1, optScale := some (q8.refScale 0 1), isZero := false } ]
    [] []

theorem test_catches_lds_conflict :
    resolveSource ldsConflictSrc = .error (.ldsConflict "weight" 0 0 (p0 0) (p0 8)) := by rfl

-- Tiling grid with N-tail (N=3, K=64, TN=2, TK=32, GN=2, GK=2) -> ok; GN=1 -> droppedTail.
private def q8_64 : QuantKind := .q8Interleaved 68 0
private def mkRow64 (n : Nat) : List Access :=
  (List.range 32).map fun k =>
    { prov := p0 k, outN := n, actK := k, code := q8_64.refCode n k, scale := q8_64.refScale n k }

private def goodGrid : TileGridSpec :=
  { N := 3, K := 64, TN := 2, TK := 32, GN := 2, GK := 2, quant := q8_64,
    physBufBytes := 204, maxPhysByte := 204,
    interior := .direct (mkRow64 0 ++ mkRow64 1),
    tailN := .direct (mkRow64 0),
    tailK := .direct [], tailNK := .direct [] }

set_option maxRecDepth 4000 in
theorem test_good_grid : (checkTileGridSpec goodGrid).isOk = true := by rfl

theorem test_grid_dropped_tail :
    checkTileGridSpec { goodGrid with GN := 1 } = .error (.droppedTail 2 0) := by rfl

end TileLayout.Tests
