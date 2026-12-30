namespace TileLayout

/-- Physical code location: byte + bit shift, with optional high-bit plane (e.g. Q6_K). -/
structure CodeSite where
  loByte  : Nat
  loShift : Nat := 0
  hiByte  : Option Nat := none
  hiShift : Nat := 0
  deriving DecidableEq, Repr, BEq

/-- Physical scale/metadata location: superblock/record scale byte + sub-block key. -/
structure ScaleSite where
  dByte  : Nat
  subKey : Nat
  deriving DecidableEq, Repr, BEq

/-- Execution provenance for violation witnesses. -/
structure Prov where
  wg   : Nat
  wave : Nat
  lane : Nat
  iter : Nat
  elem : Nat
  deriving DecidableEq, Repr, BEq

/-- One active contributing weight read paired with output row `outN` and activation `actK`. -/
structure Access where
  prov  : Prov
  outN  : Nat
  actK  : Nat
  code  : CodeSite
  scale : ScaleSite
  deriving DecidableEq, Repr, BEq

/-- Reference quantization layout families (shift-equivariant along `(rowPeriod, kPeriod)`). -/
inductive QuantKind where
  | q8Interleaved (rowBytes origin : Nat)
  | q8SplitScales (rowBytes blocks origin : Nat)
  deriving DecidableEq, Repr, BEq

namespace QuantKind

def rowPeriod : QuantKind → Nat
  | q8Interleaved .. => 1
  | q8SplitScales .. => 4

def kPeriod : QuantKind → Nat
  | q8Interleaved .. => 32
  | q8SplitScales .. => 32

def refCode : QuantKind → Nat → Nat → CodeSite
  | q8Interleaved rb orig, n, k =>
      { loByte := orig + n * rb + (k / 32) * 34 + 2 + k % 32 }
  | q8SplitScales rb blks orig, n, k =>
      let grp := orig + (n / 4) * (4 * rb)
      let row := (k / 32) * 4 + n % 4
      { loByte := grp + blks * 8 + row * 32 + k % 32 }

def refScale : QuantKind → Nat → Nat → ScaleSite
  | q8Interleaved rb orig, n, k =>
      let b := orig + n * rb + (k / 32) * 34
      { dByte := b, subKey := b }
  | q8SplitScales rb _ orig, n, k =>
      let grp := orig + (n / 4) * (4 * rb)
      let b := grp + ((k / 32) * 4 + n % 4) * 2
      { dByte := b, subKey := b }

def shiftCode : QuantKind → Nat → Nat → CodeSite → CodeSite
  | q8Interleaved rb _, dn, dk, c =>
      let d := dn * rb + (dk / 32) * 34
      { c with loByte := c.loByte + d, hiByte := c.hiByte.map (· + d) }
  | q8SplitScales rb _ _, dn, dk, c =>
      let d := (dn / 4) * (4 * rb) + (dk / 32) * 128
      { c with loByte := c.loByte + d, hiByte := c.hiByte.map (· + d) }

def shiftScale : QuantKind → Nat → Nat → ScaleSite → ScaleSite
  | q8Interleaved rb _, dn, dk, s =>
      let d := dn * rb + (dk / 32) * 34
      { dByte := s.dByte + d, subKey := s.subKey + d }
  | q8SplitScales rb _ _, dn, dk, s =>
      let d := (dn / 4) * (4 * rb) + (dk / 32) * 8
      { dByte := s.dByte + d, subKey := s.subKey + d }

theorem refCode_shift (Q : QuantKind) {dn dk : Nat}
    (hn : Q.rowPeriod ∣ dn) (hk : Q.kPeriod ∣ dk) (n k : Nat) :
    Q.refCode (dn + n) (dk + k) = Q.shiftCode dn dk (Q.refCode n k) := by
  cases Q with
  | q8Interleaved rb orig =>
    rcases hk with ⟨kb, rfl⟩
    simp [refCode, shiftCode, kPeriod, Nat.add_mul, Nat.mul_add_div]
    omega
  | q8SplitScales rb blks orig =>
    rcases hn with ⟨nb, rfl⟩
    rcases hk with ⟨kb, rfl⟩
    simp [refCode, shiftCode, rowPeriod, kPeriod, Nat.add_mul, Nat.mul_add_div]
    omega

theorem refScale_shift (Q : QuantKind) {dn dk : Nat}
    (hn : Q.rowPeriod ∣ dn) (hk : Q.kPeriod ∣ dk) (n k : Nat) :
    Q.refScale (dn + n) (dk + k) = Q.shiftScale dn dk (Q.refScale n k) := by
  cases Q with
  | q8Interleaved rb orig =>
    rcases hk with ⟨kb, rfl⟩
    simp [refScale, shiftScale, kPeriod, Nat.add_mul, Nat.mul_add_div]
    omega
  | q8SplitScales rb blks orig =>
    rcases hn with ⟨nb, rfl⟩
    rcases hk with ⟨kb, rfl⟩
    simp [refScale, shiftScale, rowPeriod, kPeriod, Nat.add_mul, Nat.mul_add_div]
    omega

end QuantKind

def countAt (L : List Access) (n k : Nat) : Nat :=
  (L.filter fun a => a.outN == n && a.actK == k).length

/-- Four obligations for a lossless matrix weight tile layout. -/
structure ValidTileLayout (N K : Nat) (Q : QuantKind) (L : List Access) : Prop where
  bounds     : ∀ a ∈ L, a.outN < N ∧ a.actK < K
  coverOnce  : ∀ n < N, ∀ k < K, countAt L n k = 1
  codeMatch  : ∀ a ∈ L, a.code = Q.refCode a.outN a.actK
  scaleMatch : ∀ a ∈ L, a.scale = Q.refScale a.outN a.actK

def refDot (K : Nat) (Q : QuantKind) (W : CodeSite → ScaleSite → Int)
    (X : Nat → Int) (n : Nat) : Int :=
  ((List.range K).map fun k => W (Q.refCode n k) (Q.refScale n k) * X k).sum

def kernelDot (L : List Access) (W : CodeSite → ScaleSite → Int)
    (X : Nat → Int) (n : Nat) : Int :=
  ((L.filter fun a => a.outN == n).map fun a => W a.code a.scale * X a.actK).sum

private theorem sum_int_perm {l₁ l₂ : List Int} (h : l₁.Perm l₂) : l₁.sum = l₂.sum := by
  induction h with
  | nil => rfl
  | cons x _ ih => simp [List.sum_cons, ih]
  | swap x y l => simp [List.sum_cons]; omega
  | trans _ _ ih₁ ih₂ => exact ih₁.trans ih₂

private theorem count_map_actK (L : List Access) (n k : Nat) :
    ((L.filter fun a => a.outN == n).map Access.actK).count k = countAt L n k := by
  induction L with
  | nil => rfl
  | cons a rest ih =>
    by_cases hn : a.outN = n <;> by_cases hk : a.actK = k <;>
      simp [countAt, hn, hk] at ih ⊢ <;> omega

/-- Soundness of `ValidTileLayout`: exact matrix-vector dot equivalence for every row `n < N`. -/
theorem valid_implies_exact_dot {N K : Nat} {Q : QuantKind} {L : List Access}
    (h : ValidTileLayout N K Q L) (W : CodeSite → ScaleSite → Int) (X : Nat → Int)
    (n : Nat) (hn : n < N) :
    kernelDot L W X n = refDot K Q W X n := by
  let rowL := L.filter fun a => a.outN == n
  have hmap : rowL.map (fun a => W a.code a.scale * X a.actK) =
      (rowL.map Access.actK).map (fun k => W (Q.refCode n k) (Q.refScale n k) * X k) := by
    rw [List.map_map]
    apply List.map_congr_left
    intro a ha
    have haL : a ∈ L := (List.mem_filter.mp ha).1
    have han : a.outN = n := by simpa using (List.mem_filter.mp ha).2
    simp [Function.comp, h.codeMatch a haL, h.scaleMatch a haL, han]
  have hperm : (rowL.map Access.actK).Perm (List.range K) := by
    rw [List.perm_iff_count]
    intro k
    rw [count_map_actK]
    by_cases hk : k < K
    · rw [h.coverOnce n hn k hk]
      have hnd : (List.range K).Nodup := List.nodup_range
      rw [List.Nodup.count hnd, ite_eq_left_iff.mpr (fun h => absurd (List.mem_range.mpr hk) h)]
    · have h0 : countAt L n k = 0 := by
        unfold countAt
        rw [List.length_eq_zero_iff, List.filter_eq_nil_iff]
        intro a ha
        have hlt := (h.bounds a ha).2
        simp; intro _; omega
      rw [h0, List.count_eq_zero.mpr (by simp [List.mem_range]; omega)]
  unfold kernelDot refDot
  rw [hmap]
  exact sum_int_perm (hperm.map _)

end TileLayout
