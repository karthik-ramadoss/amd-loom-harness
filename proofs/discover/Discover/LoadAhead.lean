/-
  L2b: loading ahead with cache capacity `C`. Any stretch using `B` distinct bytes moves at least
  `B - C` bytes from memory, taking at least `(B - C) / R` (and with a warm chain, at least
  `max(chain, (B - C) / R)`), whatever overlaps (`k >= 0` only).
  Includes counterexamples (cache not counted; same bytes counted twice; non-upper rate) and
  a multi-stretch certificate checker with kernel-verified (`decide`) tests and rejected forgeries.
-/
import Discover.Graph
import Discover.Rules
import Discover.Certificate
import Discover.SharedResource

namespace Discover

private theorem listSum_add_fin {m : Nat} (f g : Fin m → Nat) :
    ∀ xs : List (Fin m), listSum f xs + listSum g xs = listSum (fun i => f i + g i) xs
  | [] => rfl
  | _ :: r => by have ih := listSum_add_fin f g r; simp only [listSum]; omega

private theorem listSum_mono_fin {m : Nat} {f g : Fin m → Nat} :
    ∀ {xs : List (Fin m)}, (∀ i ∈ xs, f i ≤ g i) → listSum f xs ≤ listSum g xs
  | [], _ => Nat.le_refl 0
  | u :: _, h => Nat.add_le_add (h u List.mem_cons_self)
      (listSum_mono_fin fun v hv => h v (List.mem_cons_of_mem u hv))

private theorem listSum_le_sumMap_fin {m : Nat} (f : Fin m → Nat) :
    ∀ {ys xs : List (Fin m)}, xs.Nodup → (∀ a ∈ xs, a ∈ ys) → listSum f xs ≤ sumMap f ys
  | _, [], _, _ => Nat.zero_le _
  | ys, a :: r, hNd, hSub => by
      rcases List.nodup_cons.mp hNd with ⟨hNot, hNdR⟩
      have ha : a ∈ ys := hSub a List.mem_cons_self
      have hSubR : ∀ b ∈ r, b ∈ ys := fun b hb => hSub b (List.mem_cons_of_mem a hb)
      have hSplit : ∀ zs : List (Fin m),
          sumMap (fun v => if v = a then f v else 0) zs +
          sumMap (fun v => if v = a then 0 else f v) zs = sumMap f zs := by
        intro zs; induction zs with
        | nil => rfl
        | cons u t ih => simp only [sumMap]; by_cases hu : u = a <;> simp [hu] <;> omega
      have hA : f a ≤ sumMap (fun v => if v = a then f v else 0) ys := by
        clear hNot hNdR hSubR hSplit hSub hNd; induction ys with
        | nil => cases ha
        | cons u t ih =>
            simp only [sumMap]
            rcases List.mem_cons.mp ha with rfl | ht
            · simp
            · exact Nat.le_trans (ih ht) (Nat.le_add_left _ _)
      have hR : listSum f r ≤ sumMap (fun v => if v = a then 0 else f v) ys := by
        have hEq : listSum f r = listSum (fun v => if v = a then 0 else f v) r := by
          clear ha hSubR hSplit hA hNdR hSub hNd; induction r with
          | nil => rfl
          | cons u t ih =>
              have hne : u ≠ a := fun e => hNot (e ▸ List.mem_cons_self)
              simp only [listSum, hne, ↓reduceIte, ih fun hm => hNot (List.mem_cons_of_mem u hm)]
        rw [hEq]
        exact listSum_le_sumMap_fin (fun v => if v = a then 0 else f v) hNdR hSubR
      have hS := hSplit ys
      simp only [listSum]; omega

/-- Any duplicate-free subset `used` of distinct items `Fin m` sums to at most `sumFin f`. -/
theorem listSum_le_sumFin {m : Nat} (f : Fin m → Nat) {used : List (Fin m)} (hNd : used.Nodup) :
    listSum f used ≤ sumFin f :=
  listSum_le_sumMap_fin f hNd fun a _ => List.mem_finRange a

/-- L2b (Minimum bytes moved): if `used` are distinct items (`used.Nodup`), total cache at `t0`
    holds `sumFin inCache ≤ C`, and every used item's bytes come from cache or memory movement,
    then at least `listSum size used - C` bytes move during the stretch. -/
theorem l2b_min_bytes_moved {m C : Nat} {size inCache moved : Fin m → Nat} {used : List (Fin m)}
    (hNd : used.Nodup) (hCache : sumFin inCache ≤ C)
    (hSupply : ∀ i ∈ used, size i ≤ inCache i + moved i) :
    listSum size used - C ≤ listSum moved used := by
  have h1 : listSum size used ≤ listSum inCache used + listSum moved used := by
    rw [listSum_add_fin]; exact listSum_mono_fin hSupply
  have h2 : listSum inCache used ≤ C := Nat.le_trans (listSum_le_sumFin inCache hNd) hCache
  omega

/-- L2b (Cross-multiplied time bound): using `B ≤ listSum size used` distinct bytes in `[t0, t1]`
    with cache `C` and memory rate `≤ R` per `unitNs` takes `(B - C) * unitNs ≤ R * (t1 - t0)`. -/
theorem l2b_load_ahead_mul {m t0 t1 R unitNs C B : Nat} {size inCache : Fin m → Nat}
    {used : List (Fin m)} (cap : SharedResourceCap m t0 t1 R unitNs)
    (hNd : used.Nodup) (hCache : sumFin inCache ≤ C)
    (hSupply : ∀ i ∈ used, size i ≤ inCache i + cap.served i) (hB : B ≤ listSum size used) :
    (B - C) * unitNs ≤ R * (t1 - t0) :=
  rule2_rate (Nat.le_trans (Nat.sub_le_sub_right hB C) (l2b_min_bytes_moved hNd hCache hSupply))
    (cap.rate_bound used hNd)

/-- L2b whole-ns floor bound: `((B - C) * unitNs) / R ≤ t1 - t0`. -/
theorem l2b_load_ahead_time {m t0 t1 R unitNs C B : Nat} {size inCache : Fin m → Nat}
    {used : List (Fin m)} (cap : SharedResourceCap m t0 t1 R unitNs)
    (hNd : used.Nodup) (hCache : sumFin inCache ≤ C)
    (hSupply : ∀ i ∈ used, size i ≤ inCache i + cap.served i) (hB : B ≤ listSum size used) :
    ((B - C) * unitNs) / R ≤ t1 - t0 :=
  Nat.div_le_of_le_mul (l2b_load_ahead_mul cap hNd hCache hSupply hB)

/-- L2b + L2d(b) combined stretch bound: every schedule, however clever, takes at least
    `max(warm_chain, (B - C) / R)` on `[t0, t1]`. -/
theorem l2b_stretch_max_bound {n m T t0 t1 R unitNs C : Nat} {G : ExecGraph n}
    {dur lb start : Fin n → Nat} {c : List (Fin n)} {size inCache : Fin m → Nat}
    {used : List (Fin m)}
    (hSched : ValidSchedule G dur start T) (hLb : ∀ v, lb v ≤ dur v)
    (hChain : IsChain G.dep c) (hInC : ∀ v ∈ c, InStretch dur start t0 t1 v)
    (cap : SharedResourceCap m t0 t1 R unitNs) (hNd : used.Nodup)
    (hCache : sumFin inCache ≤ C) (hSupply : ∀ i ∈ used, size i ≤ inCache i + cap.served i) :
    max (listSum lb c) (((listSum size used - C) * unitNs) / R) ≤ t1 - t0 :=
  Nat.max_le.mpr ⟨chain_in_stretch hSched hLb hChain hInC,
    l2b_load_ahead_time cap hNd hCache hSupply (Nat.le_refl _)⟩

section CounterexamplesL2b

/-- Counterexample 1 (cache not counted): 100-byte item with 64 bytes cached at `t0` moves only
    `36` bytes at `R = 10` (`unitNs = 1`), finishing in `4` ns. Forgetting `C` claims `100/10 = 10 > 4`. -/
theorem l2b_ce_cache_not_counted :
    let u0 : Fin 1 := ⟨0, by decide⟩
    let size : Fin 1 → Nat := fun _ => 100
    let inCache : Fin 1 → Nat := fun _ => 64
    let moved : Fin 1 → Nat := fun _ => 36
    sumFin inCache ≤ 64 ∧ (∀ i ∈ [u0], size i ≤ inCache i + moved i) ∧
    listSum moved [u0] * 1 ≤ 10 * 4 ∧ 4 < (listSum size [u0] * 1) / 10 := by decide

/-- Counterexample 2 (same bytes counted twice): 60-byte item fits completely in 64-byte cache
    (`moved = 0`, stretch `0` ns). Counting it twice (`used = [0, 0]`, `¬ Nodup`) claims
    `120 - 64 = 56` moved bytes and `56 / 10 = 5 > 0` ns. -/
theorem l2b_ce_same_bytes_twice :
    let u0 : Fin 1 := ⟨0, by decide⟩
    let size : Fin 1 → Nat := fun _ => 60
    let inCache : Fin 1 → Nat := fun _ => 60
    let moved : Fin 1 → Nat := fun _ => 0
    ¬ [u0, u0].Nodup ∧ sumFin inCache ≤ 64 ∧ (∀ i ∈ [u0, u0], size i ≤ inCache i + moved i) ∧
    listSum moved [u0, u0] * 1 ≤ 10 * 0 ∧ 0 < ((listSum size [u0, u0] - 64) * 1) / 10 := by decide

/-- Counterexample 3 (rate `R` not an upper limit): `B - C = 100` moved at true rate `20` finishes
    in `5` ns, below the invalid bound `100 / 10 = 10` using non-upper rate `10`. -/
theorem l2b_ce_rate_not_upper :
    100 * 1 ≤ 20 * 5 ∧ ¬ (100 * 1 ≤ 10 * 5) ∧ 5 < (100 * 1) / 10 := by decide

/-- Counterexample 4 (`hSupply` fails — item not actually read): a 100-byte item whose bytes are
    skipped (`inCache = 0, moved = 0`) finishes in `0` ns, violating `(100 - 64) / 10 = 3`. -/
theorem l2b_ce_not_supplied :
    let u0 : Fin 1 := ⟨0, by decide⟩
    let size : Fin 1 → Nat := fun _ => 100
    let inCache : Fin 1 → Nat := fun _ => 0
    let moved : Fin 1 → Nat := fun _ => 0
    [u0].Nodup ∧ sumFin inCache ≤ 64 ∧ ¬ (size u0 ≤ inCache u0 + moved u0) ∧
    listSum moved [u0] * 1 ≤ 10 * 0 ∧ 0 < ((listSum size [u0] - 64) * 1) / 10 := by decide

end CounterexamplesL2b

/-- One stretch in a loading-ahead ceiling certificate. -/
structure StretchSpec where
  todayNs : Nat
  warmLbNs : Nat
  usedBufs : List Nat
  cacheBytes : Nat

/-- Multi-stretch loading-ahead ceiling certificate (`fixedStepNs` is the unchanged non-stretch time). -/
structure LoadAheadCert where
  bufSizes : Array Nat
  rate : Nat
  unitNs : Nat
  fixedStepNs : Nat
  percent : Nat
  stretches : Array StretchSpec

def stretchLb (bufSizes : Array Nat) (rate unitNs : Nat) (s : StretchSpec) : Nat :=
  max s.warmLbNs (((sumNodes bufSizes s.usedBufs - s.cacheBytes) * unitNs) / rate)

def stretchOk (bufSizes : Array Nat) (rate unitNs : Nat) (s : StretchSpec) : Bool :=
  s.usedBufs.all (fun i => decide (i < bufSizes.size)) && nodupNat s.usedBufs &&
  decide (stretchLb bufSizes rate unitNs s ≤ s.todayNs)

def checkLoadAheadAux (c : LoadAheadCert) (lbAcc todayAcc : Nat) :
    List (Fin c.stretches.size) → Option (Nat × Nat)
  | [] => some (lbAcc, todayAcc)
  | i :: r =>
      let s := c.stretches[i.val]
      if stretchOk c.bufSizes c.rate c.unitNs s then
        checkLoadAheadAux c (lbAcc + stretchLb c.bufSizes c.rate c.unitNs s) (todayAcc + s.todayNs) r
      else none

/-- Validate every stretch (`usedBufs` in bounds & duplicate-free, `lb ≤ todayNs`) and return
    `some (totalLbNs, totalTodayNs)`. -/
def checkLoadAheadSummary (c : LoadAheadCert) : Option (Nat × Nat) :=
  if 0 < c.rate then checkLoadAheadAux c c.fixedStepNs c.fixedStepNs (List.finRange c.stretches.size) else none

/-- Exclude `+c.percent%` across all stretches under any loading-ahead schedule. -/
def checkLoadAhead (c : LoadAheadCert) : Bool :=
  match checkLoadAheadSummary c with
  | some (lbTot, todayTot) => decide (0 < todayTot) && decide (todayTot * 100 < lbTot * (100 + c.percent))
  | none => false

private theorem checkLoadAheadAux_spec (c : LoadAheadCert) :
    ∀ (xs : List (Fin c.stretches.size)) {lbAcc todayAcc lbTot todayTot : Nat},
      checkLoadAheadAux c lbAcc todayAcc xs = some (lbTot, todayTot) →
      (∀ i ∈ xs, stretchOk c.bufSizes c.rate c.unitNs c.stretches[i.val] = true) ∧
      lbTot = lbAcc + sumMap (fun i => stretchLb c.bufSizes c.rate c.unitNs c.stretches[i.val]) xs ∧
      todayTot = todayAcc + sumMap (fun i => c.stretches[i.val].todayNs) xs
  | [], _, _, _, _, h => by cases h; exact ⟨(fun _ hm => nomatch hm), by simp [sumMap], by simp [sumMap]⟩
  | i :: r, _, _, _, _, h => by
      dsimp only [checkLoadAheadAux] at h; split at h
      · next hOk =>
          rcases checkLoadAheadAux_spec c r h with ⟨hA, hL, hT⟩
          refine ⟨fun j hj => (List.mem_cons.mp hj).elim (fun e => e ▸ hOk) (hA j), ?_, ?_⟩
          · simp only [sumMap]; omega
          · simp only [sumMap]; omega
      · cases h

/-- Soundness of `checkLoadAhead`: if `checkLoadAhead c = true`, then any schedule whose
    stretches `[t0 j, t1 j]` obey their warm-chain lower bounds, cache capacities `cacheBytes`,
    and memory rate `SharedResourceCap` has total time `actualNs ≥ fixedStepNs + ∑ (t1 j - t0 j)`
    strictly missing `+c.percent%` faster than `todayTot`. -/
theorem checkLoadAhead_sound {c : LoadAheadCert} (hCheck : checkLoadAhead c = true)
    {t0 t1 : Fin c.stretches.size → Nat}
    {inCache : Fin c.stretches.size → Fin c.bufSizes.size → Nat}
    (cap : ∀ j : Fin c.stretches.size, SharedResourceCap c.bufSizes.size (t0 j) (t1 j) c.rate c.unitNs)
    (hWarm : ∀ j : Fin c.stretches.size, c.stretches[j.val].warmLbNs ≤ t1 j - t0 j)
    (hCache : ∀ j : Fin c.stretches.size, sumFin (inCache j) ≤ c.stretches[j.val].cacheBytes)
    (hSupply : ∀ j : Fin c.stretches.size, ∀ i ∈ toFinChain c.bufSizes.size c.stretches[j.val].usedBufs,
      c.bufSizes[i.val]! ≤ inCache j i + (cap j).served i)
    {actualNs : Nat} (hTot : c.fixedStepNs + sumFin (fun j : Fin c.stretches.size => t1 j - t0 j) ≤ actualNs) :
    (c.fixedStepNs + sumFin (fun j : Fin c.stretches.size => c.stretches[j.val].todayNs)) * 100 <
      actualNs * (100 + c.percent) := by
  unfold checkLoadAhead at hCheck
  cases hS : checkLoadAheadSummary c with
  | none => rw [hS] at hCheck; cases hCheck
  | some p =>
      rcases p with ⟨lbTot, todayTot⟩; rw [hS] at hCheck
      simp only [Bool.and_eq_true, decide_eq_true_eq] at hCheck
      unfold checkLoadAheadSummary at hS; split at hS
      · rcases checkLoadAheadAux_spec c (List.finRange c.stretches.size) hS with ⟨hAll, hL, hT⟩
        have hEach : ∀ j ∈ List.finRange c.stretches.size,
            stretchLb c.bufSizes c.rate c.unitNs c.stretches[j.val] ≤ t1 j - t0 j := by
          intro j hj
          have hOk := hAll j hj
          simp only [stretchOk, Bool.and_eq_true, List.all_eq_true, decide_eq_true_eq] at hOk
          have hNd := toFinChain_nodup hOk.1.1 hOk.1.2
          have hBw := l2b_load_ahead_time (cap j) hNd (hCache j) (hSupply j) (Nat.le_refl _)
          rw [← sumNodes_eq c.bufSizes hOk.1.1] at hBw
          exact Nat.max_le.mpr ⟨hWarm j, hBw⟩
        have hSum : lbTot ≤ actualNs := Nat.le_trans (hL ▸ Nat.add_le_add_left (sumMap_mono hEach) _) hTot
        change (c.fixedStepNs + sumMap (fun j : Fin c.stretches.size => c.stretches[j.val].todayNs)
          (List.finRange c.stretches.size)) * 100 < _
        rw [← hT]
        exact Nat.lt_of_lt_of_le hCheck.2 (Nat.mul_le_mul_right _ hSum)
      · cases hS

section InventedLoadAheadTests

/-- Small 2-stretch invented cert: buffers `[50, 40, 40]`, cache `60`, `R=1, unitNs=1`.
    Stretch 0 (`[0,1]`, `B=90`, `B-C=30`, `warm=20`): bandwidth `30` wins.
    Stretch 1 (`[1,2]`, `B=80`, `B-C=20`, `warm=35`): warm chain `35` wins.
    `fixed=25`, `today=100`, `lb=90`: `+12%` excluded (`10000 < 90*112`), `+10%` open. -/
def smallLoadAheadCert : LoadAheadCert :=
  ⟨#[50, 40, 40], 1, 1, 25, 12, #[⟨35, 20, [0, 1], 60⟩, ⟨40, 35, [1, 2], 60⟩]⟩

theorem smallLoadAheadCert_valid : checkLoadAhead smallLoadAheadCert = true := by decide
theorem smallLoadAheadCert_open_10pct : checkLoadAhead { smallLoadAheadCert with percent := 10 } = false := by decide
theorem smallLoadAheadCert_forged_dup_buf :
    checkLoadAhead { smallLoadAheadCert with stretches := #[⟨35, 20, [0, 0, 1], 60⟩, ⟨40, 35, [1, 2], 60⟩] } = false := by decide
theorem smallLoadAheadCert_forged_oob_buf :
    checkLoadAhead { smallLoadAheadCert with stretches := #[⟨35, 20, [0, 9], 60⟩, ⟨40, 35, [1, 2], 60⟩] } = false := by decide
theorem smallLoadAheadCert_forged_zero_rate :
    checkLoadAhead { smallLoadAheadCert with rate := 0 } = false := by decide
theorem smallLoadAheadCert_forged_lb_above_today :
    checkLoadAhead { smallLoadAheadCert with stretches := #[⟨25, 20, [0, 1], 60⟩, ⟨40, 35, [1, 2], 60⟩] } = false := by decide

end InventedLoadAheadTests

end Discover
