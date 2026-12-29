import TileLayout.Spec

namespace TileLayout

/-- Representative interior and boundary tail tiles for a full `(N, K)` matrix. -/
structure TileGrid where
  N        : Nat
  K        : Nat
  TN       : Nat
  TK       : Nat
  GN       : Nat
  GK       : Nat
  quant    : QuantKind
  interior : List Access
  tailN    : List Access
  tailK    : List Access
  tailNK   : List Access
  deriving DecidableEq, Repr, BEq

def shiftAccess (Q : QuantKind) (wgId n0 k0 : Nat) (a : Access) : Access :=
  { prov  := { a.prov with wg := wgId }
    outN  := n0 + a.outN
    actK  := k0 + a.actK
    code  := Q.shiftCode n0 k0 a.code
    scale := Q.shiftScale n0 k0 a.scale }

def TileGrid.tileFor (g : TileGrid) (gn gk : Nat) : List Access :=
  let n0 := gn * g.TN
  let k0 := gk * g.TK
  if n0 + g.TN ≤ g.N then
    if k0 + g.TK ≤ g.K then g.interior
    else if k0 < g.K then g.tailK
    else []
  else if n0 < g.N then
    if k0 + g.TK ≤ g.K then g.tailN
    else if k0 < g.K then g.tailNK
    else []
  else []

def expandGrid (g : TileGrid) : List Access :=
  (List.range g.GN).flatMap fun gn =>
    (List.range g.GK).flatMap fun gk =>
      (g.tileFor gn gk).map (shiftAccess g.quant (gn * g.GK + gk) (gn * g.TN) (gk * g.TK))

private theorem countAt_append (l₁ l₂ : List Access) (n k : Nat) :
    countAt (l₁ ++ l₂) n k = countAt l₁ n k + countAt l₂ n k := by
  simp [countAt, List.filter_append, List.length_append]

private theorem countAt_flatMap {α : Type} (xs : List α) (f : α → List Access) (n k : Nat) :
    countAt (xs.flatMap f) n k = (xs.map fun x => countAt (f x) n k).sum := by
  induction xs with
  | nil => rfl
  | cons x rest ih =>
    simp [List.flatMap_cons, countAt_append, List.map_cons, List.sum_cons, ih]

private theorem sum_eq_zero_of_all {l : List Nat} (h : ∀ x ∈ l, x = 0) : l.sum = 0 := by
  induction l with
  | nil => rfl
  | cons x rest ih =>
    simp [List.sum_cons, h x (List.mem_cons_self ..), ih (fun y hy => h y (List.mem_cons_of_mem _ hy))]

private theorem sum_range_unique (m i : Nat) (f : Nat → Nat)
    (hi : i < m) (h0 : ∀ j < m, j ≠ i → f j = 0) :
    ((List.range m).map f).sum = f i := by
  induction m with
  | zero => omega
  | succ m ih =>
    rw [List.range_succ, List.map_append, List.sum_append, List.map_singleton, List.sum_singleton]
    by_cases h : i = m
    · subst h
      have hpre : ((List.range i).map f).sum = 0 := by
        apply sum_eq_zero_of_all
        intro x hx
        rcases List.mem_map.mp hx with ⟨j, hj, rfl⟩
        exact h0 j (by have := List.mem_range.mp hj; omega) (by have := List.mem_range.mp hj; omega)
      omega
    · have him : i < m := by omega
      have hlast : f m = 0 := h0 m (Nat.lt_succ_self m) (Ne.symm h)
      have hrec := ih him (fun j hj hne => h0 j (Nat.lt_succ_of_lt hj) hne)
      omega

private theorem countAt_shift_eq (Q : QuantKind) (wgId n0 k0 : Nat)
    (L : List Access) (rn rk : Nat) :
    countAt (L.map (shiftAccess Q wgId n0 k0)) (n0 + rn) (k0 + rk) = countAt L rn rk := by
  induction L with
  | nil => rfl
  | cons a rest ih =>
    unfold countAt at ih ⊢
    simp [List.map_cons, List.filter_cons, shiftAccess] at ih ⊢
    by_cases hn : a.outN = rn <;> by_cases hk : a.actK = rk <;> simp [hn, hk, ih]

private theorem countAt_shift_zero_of_out (Q : QuantKind) (wgId n0 k0 : Nat)
    (L : List Access) (n k : Nat)
    (hout : ∀ a ∈ L, n0 + a.outN ≠ n ∨ k0 + a.actK ≠ k) :
    countAt (L.map (shiftAccess Q wgId n0 k0)) n k = 0 := by
  unfold countAt
  rw [List.length_eq_zero_iff, List.filter_eq_nil_iff]
  intro b hb
  rcases List.mem_map.mp hb with ⟨a, ha, rfl⟩
  simp [shiftAccess]
  intro hn hk
  rcases hout a ha with h1 | h2
  · exact h1 hn
  · exact h2 hk

private theorem tileFor_valid (g : TileGrid) (hTN : 0 < g.TN) (hTK : 0 < g.TK)
    (hInt : g.TN ≤ g.N → g.TK ≤ g.K → ValidTileLayout g.TN g.TK g.quant g.interior)
    (hTN_ : g.N % g.TN ≠ 0 → g.TK ≤ g.K → ValidTileLayout (g.N % g.TN) g.TK g.quant g.tailN)
    (hTK_ : g.TN ≤ g.N → g.K % g.TK ≠ 0 → ValidTileLayout g.TN (g.K % g.TK) g.quant g.tailK)
    (hTNK : g.N % g.TN ≠ 0 → g.K % g.TK ≠ 0 →
      ValidTileLayout (g.N % g.TN) (g.K % g.TK) g.quant g.tailNK)
    (gn gk : Nat) :
    ValidTileLayout (min g.TN (g.N - gn * g.TN)) (min g.TK (g.K - gk * g.TK))
      g.quant (g.tileFor gn gk) := by
  have rem_eq : ∀ (M T idx : Nat), 0 < T → idx * T < M → ¬ (idx * T + T ≤ M) →
      M - idx * T = M % T ∧ M % T ≠ 0 := by
    intro M T idx hT hlt hge
    have hdiv : M / T = idx := by
      apply Nat.div_eq_of_lt_le
      · omega
      · have : (idx + 1) * T = idx * T + T := by rw [Nat.add_mul, Nat.one_mul]
        omega
    have hmod := Nat.div_add_mod M T
    rw [hdiv] at hmod
    have : T * idx = idx * T := Nat.mul_comm T idx
    omega
  unfold TileGrid.tileFor
  by_cases hn1 : gn * g.TN + g.TN ≤ g.N
  · by_cases hk1 : gk * g.TK + g.TK ≤ g.K
    · have h1 : min g.TN (g.N - gn * g.TN) = g.TN := by omega
      have h2 : min g.TK (g.K - gk * g.TK) = g.TK := by omega
      simp [hn1, hk1, h1, h2]
      exact hInt (by omega) (by omega)
    · by_cases hk2 : gk * g.TK < g.K
      · rcases rem_eq g.K g.TK gk hTK hk2 hk1 with ⟨hrem, hne⟩
        have h1 : min g.TN (g.N - gn * g.TN) = g.TN := by omega
        have h2 : min g.TK (g.K - gk * g.TK) = g.K % g.TK := by omega
        simp [hn1, hk1, hk2, h1, h2]
        exact hTK_ (by omega) hne
      · have h2 : min g.TK (g.K - gk * g.TK) = 0 := by omega
        simp [hn1, hk1, hk2, h2]
        exact ⟨by simp, by intro _ _ _ h; omega, by simp, by simp⟩
  · by_cases hn2 : gn * g.TN < g.N
    · rcases rem_eq g.N g.TN gn hTN hn2 hn1 with ⟨hremN, hneN⟩
      have h1 : min g.TN (g.N - gn * g.TN) = g.N % g.TN := by omega
      by_cases hk1 : gk * g.TK + g.TK ≤ g.K
      · have h2 : min g.TK (g.K - gk * g.TK) = g.TK := by omega
        simp [hn1, hn2, hk1, h1, h2]
        exact hTN_ hneN (by omega)
      · by_cases hk2 : gk * g.TK < g.K
        · rcases rem_eq g.K g.TK gk hTK hk2 hk1 with ⟨hremK, hneK⟩
          have h2 : min g.TK (g.K - gk * g.TK) = g.K % g.TK := by omega
          simp [hn1, hn2, hk1, hk2, h1, h2]
          exact hTNK hneN hneK
        · have h2 : min g.TK (g.K - gk * g.TK) = 0 := by omega
          simp [hn1, hn2, hk1, hk2, h2]
          exact ⟨by simp, by intro _ _ _ h; omega, by simp, by simp⟩
    · have h1 : min g.TN (g.N - gn * g.TN) = 0 := by omega
      simp [hn1, hn2, h1]
      exact ⟨by simp, by intro _ h; omega, by simp, by simp⟩

/-- Tiling-reduction theorem: valid interior + boundary tail tiles imply full `(N, K)` validity. -/
theorem tileGrid_sound (g : TileGrid)
    (hTN : 0 < g.TN) (hTK : 0 < g.TK)
    (hpN : g.quant.rowPeriod ∣ g.TN) (hpK : g.quant.kPeriod ∣ g.TK)
    (hGN : g.N ≤ g.GN * g.TN) (hGK : g.K ≤ g.GK * g.TK)
    (hInt : g.TN ≤ g.N → g.TK ≤ g.K → ValidTileLayout g.TN g.TK g.quant g.interior)
    (hTN_ : g.N % g.TN ≠ 0 → g.TK ≤ g.K → ValidTileLayout (g.N % g.TN) g.TK g.quant g.tailN)
    (hTK_ : g.TN ≤ g.N → g.K % g.TK ≠ 0 → ValidTileLayout g.TN (g.K % g.TK) g.quant g.tailK)
    (hTNK : g.N % g.TN ≠ 0 → g.K % g.TK ≠ 0 →
      ValidTileLayout (g.N % g.TN) (g.K % g.TK) g.quant g.tailNK) :
    ValidTileLayout g.N g.K g.quant (expandGrid g) := by
  have htile := tileFor_valid g hTN hTK hInt hTN_ hTK_ hTNK
  refine ⟨?_, ?_, ?_, ?_⟩
  · intro b hb
    unfold expandGrid at hb
    rcases List.mem_flatMap.mp hb with ⟨gn, _, hb⟩
    rcases List.mem_flatMap.mp hb with ⟨gk, _, hb⟩
    rcases List.mem_map.mp hb with ⟨a, ha, rfl⟩
    have hbnd := (htile gn gk).bounds a ha
    simp [shiftAccess]; omega
  · intro n hn k hk
    unfold expandGrid
    rw [countAt_flatMap]
    let gn0 := n / g.TN
    let gk0 := k / g.TK
    have hgn0 : gn0 < g.GN := by
      have : gn0 * g.TN ≤ n := by
        have := Nat.div_mul_le_self n g.TN; exact this
      have hmul : gn0 * g.TN < g.GN * g.TN := by omega
      exact (Nat.mul_lt_mul_right hTN).mp hmul
    have hgk0 : gk0 < g.GK := by
      have : gk0 * g.TK ≤ k := Nat.div_mul_le_self k g.TK
      have hmul : gk0 * g.TK < g.GK * g.TK := by omega
      exact (Nat.mul_lt_mul_right hTK).mp hmul
    rw [sum_range_unique g.GN gn0 _ hgn0]
    · rw [countAt_flatMap, sum_range_unique g.GK gk0 _ hgk0]
      · have hn_eq : gn0 * g.TN + n % g.TN = n := by
          have := Nat.div_add_mod n g.TN; rw [Nat.mul_comm] at this; exact this
        have hk_eq : gk0 * g.TK + k % g.TK = k := by
          have := Nat.div_add_mod k g.TK; rw [Nat.mul_comm] at this; exact this
        have hc := countAt_shift_eq g.quant (gn0 * g.GK + gk0) (gn0 * g.TN) (gk0 * g.TK)
          (g.tileFor gn0 gk0) (n % g.TN) (k % g.TK)
        rw [hn_eq, hk_eq] at hc
        rw [hc]
        have hrn : n % g.TN < min g.TN (g.N - gn0 * g.TN) := by
          have := Nat.mod_lt n hTN; omega
        have hrk : k % g.TK < min g.TK (g.K - gk0 * g.TK) := by
          have := Nat.mod_lt k hTK; omega
        exact (htile gn0 gk0).coverOnce (n % g.TN) hrn (k % g.TK) hrk
      · intro gk' _ hne
        apply countAt_shift_zero_of_out
        intro a ha
        have hbnd := (htile gn0 gk').bounds a ha
        right
        have hlt : a.actK < g.TK := by omega
        have hdiv : (gk' * g.TK + a.actK) / g.TK = gk' := by
          rw [Nat.mul_comm, Nat.mul_add_div hTK, Nat.div_eq_of_lt hlt, Nat.add_zero]
        intro heq; apply hne; rw [← hdiv, heq]
    · intro gn' _ hne
      rw [countAt_flatMap]
      apply sum_eq_zero_of_all
      intro x hx
      rcases List.mem_map.mp hx with ⟨gk', _, rfl⟩
      apply countAt_shift_zero_of_out
      intro a ha
      have hbnd := (htile gn' gk').bounds a ha
      left
      have hlt : a.outN < g.TN := by omega
      have hdiv : (gn' * g.TN + a.outN) / g.TN = gn' := by
        rw [Nat.mul_comm, Nat.mul_add_div hTN, Nat.div_eq_of_lt hlt, Nat.add_zero]
      intro heq; apply hne; rw [← hdiv, heq]
  · intro b hb
    unfold expandGrid at hb
    rcases List.mem_flatMap.mp hb with ⟨gn, _, hb⟩
    rcases List.mem_flatMap.mp hb with ⟨gk, _, hb⟩
    rcases List.mem_map.mp hb with ⟨a, ha, rfl⟩
    simp [shiftAccess, (htile gn gk).codeMatch a ha]
    exact (g.quant.refCode_shift (Nat.dvd_trans hpN (Nat.dvd_mul_left _ _))
      (Nat.dvd_trans hpK (Nat.dvd_mul_left _ _)) a.outN a.actK).symm
  · intro b hb
    unfold expandGrid at hb
    rcases List.mem_flatMap.mp hb with ⟨gn, _, hb⟩
    rcases List.mem_flatMap.mp hb with ⟨gk, _, hb⟩
    rcases List.mem_map.mp hb with ⟨a, ha, rfl⟩
    simp [shiftAccess, (htile gn gk).scaleMatch a ha]
    exact (g.quant.refScale_shift (Nat.dvd_trans hpN (Nat.dvd_mul_left _ _))
      (Nat.dvd_trans hpK (Nat.dvd_mul_left _ _)) a.outN a.actK).symm

end TileLayout
