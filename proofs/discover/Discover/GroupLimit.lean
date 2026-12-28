/-
  L1 / L2d(c): group resource limits with chain weights (`w`, `lambda`), order-free device
  byte-rate limits, and counterexamples for every hypothesis (including probe case 1).
-/
import Discover.Graph
import Discover.Rules

namespace Discover

/-- Sum of `lb` on non-group nodes along chain `c`. -/
def keptSum (group : List (Fin n)) (lb : Fin n → Nat) (c : List (Fin n)) : Nat :=
  listSum (fun u => if u ∈ group then 0 else lb u) c
def totalWeight (wc : List (Nat × List (Fin n))) : Nat := sumMap Prod.fst wc
def coverWeight (wc : List (Nat × List (Fin n))) (u : Fin n) : Nat :=
  sumMap (fun p => if u ∈ p.2 then p.1 else 0) wc
def weightedKept (group : List (Fin n)) (lb : Fin n → Nat) (wc : List (Nat × List (Fin n))) : Nat :=
  sumMap (fun p => p.1 * keptSum group lb p.2) wc

private theorem listSum_mono_mem {f g : Fin n → Nat} :
    ∀ {xs : List (Fin n)}, (∀ u ∈ xs, f u ≤ g u) → listSum f xs ≤ listSum g xs
  | [], _ => Nat.le_refl 0
  | u :: _, h => Nat.add_le_add (h u List.mem_cons_self) (listSum_mono_mem fun v hv => h v (List.mem_cons_of_mem u hv))
private theorem listSum_congr {f g : Fin n → Nat} :
    ∀ {xs : List (Fin n)}, (∀ u ∈ xs, f u = g u) → listSum f xs = listSum g xs
  | [], _ => rfl
  | u :: _, h => by simp only [listSum, h u List.mem_cons_self, listSum_congr fun v hv => h v (List.mem_cons_of_mem u hv)]
private theorem mul_listSum (k : Nat) (f : Fin n → Nat) : ∀ xs, k * listSum f xs = listSum (fun u => k * f u) xs
  | [] => Nat.mul_zero k
  | u :: r => by simp only [listSum, Nat.mul_add, mul_listSum k f r]
private theorem listSum_add (f g : Fin n → Nat) : ∀ xs, listSum f xs + listSum g xs = listSum (fun u => f u + g u) xs
  | [] => rfl
  | u :: r => by have ih := listSum_add f g r; simp only [listSum]; omega

private theorem le_single_in_chain {dur : Fin n → Nat} {a : Fin n} :
    ∀ {c : List (Fin n)}, a ∈ c → dur a ≤ listSum (fun v => if v = a then dur v else 0) c
  | u :: r, hm => by
      simp only [listSum]
      rcases List.mem_cons.mp hm with rfl | hr
      · simp
      · exact Nat.le_trans (le_single_in_chain hr) (Nat.le_add_left _ _)

private theorem group_covered_le_grpSum (dur : Fin n → Nat) (c : List (Fin n)) :
    ∀ {g : List (Fin n)}, g.Nodup →
      listSum (fun u => if u ∈ c then dur u else 0) g ≤ listSum (fun v => if v ∈ g then dur v else 0) c
  | [], _ => Nat.zero_le _
  | a :: g, hNd => by
      rcases List.nodup_cons.mp hNd with ⟨hNot, hNdG⟩
      have hSplit : listSum (fun v => if v ∈ a :: g then dur v else 0) c =
          listSum (fun v => if v = a then dur v else 0) c + listSum (fun v => if v ∈ g then dur v else 0) c := by
        rw [listSum_add]; refine listSum_congr fun v _ => ?_
        by_cases ha : v = a
        · subst ha; simp [hNot]
        · by_cases hg : v ∈ g <;> simp [ha, hg]
      rw [hSplit]; simp only [listSum]
      have ih := group_covered_le_grpSum dur c hNdG
      by_cases hc : a ∈ c
      · simp [hc]; exact Nat.add_le_add (le_single_in_chain hc) ih
      · simp [hc]; exact Nat.le_trans ih (Nat.le_add_left _ _)

private theorem weighted_sum_aux {G : ExecGraph n} {dur lb start : Fin n → Nat} {T : Nat}
    (hSched : ValidSchedule G dur start T) {group : List (Fin n)} (hNd : group.Nodup)
    (hKept : ∀ u, u ∉ group → lb u ≤ dur u) :
    ∀ wc : List (Nat × List (Fin n)), (∀ p ∈ wc, IsChain G.dep p.2) →
      weightedKept group lb wc + listSum (fun u => coverWeight wc u * dur u) group ≤ totalWeight wc * T
  | [], _ => by
      have h0 : listSum (fun u => 0 * dur u) group = 0 := by
        have := listSum_congr (xs := group) (f := fun u => 0 * dur u) (g := fun _ => 0) fun _ _ => Nat.zero_mul _
        rw [this]; clear hSched hNd hKept this
        induction group with | nil => rfl | cons _ _ ih => simpa [listSum] using ih
      simpa [weightedKept, coverWeight, totalWeight, sumMap] using Nat.le_of_eq h0
  | (w, c) :: rest, hCh => by
      have hAdd : keptSum group lb c + listSum (fun v => if v ∈ group then dur v else 0) c ≤ listSum dur c := by
        rw [keptSum, listSum_add]
        exact listSum_mono_mem fun u _ => by by_cases hu : u ∈ group <;> simp [hu]; exact hKept u hu
      have hSplit : keptSum group lb c + listSum (fun u => if u ∈ c then dur u else 0) group ≤ T :=
        Nat.le_trans (Nat.add_le_add_left (group_covered_le_grpSum dur c hNd) _)
          (Nat.le_trans hAdd (rule1_chain hSched (fun _ => Nat.le_refl _) (hCh (w, c) List.mem_cons_self)))
      have h1 := Nat.mul_le_mul_left w hSplit
      have ih := weighted_sum_aux hSched hNd hKept rest fun p hp => hCh p (List.mem_cons_of_mem _ hp)
      have hEq : w * listSum (fun u => if u ∈ c then dur u else 0) group =
          listSum (fun u => (if u ∈ c then w else 0) * dur u) group := by
        rw [mul_listSum]; exact listSum_congr fun u _ => by by_cases hu : u ∈ c <;> simp [hu]
      have hComb : listSum (fun u => (if u ∈ c then w else 0) * dur u) group +
          listSum (fun u => coverWeight rest u * dur u) group =
          listSum (fun u => coverWeight ((w, c) :: rest) u * dur u) group := by
        rw [listSum_add]; exact listSum_congr fun u _ => (Nat.add_mul _ _ _).symm
      simp only [weightedKept, totalWeight, sumMap, Nat.add_mul] at ih ⊢
      rw [Nat.mul_add, hEq] at h1; omega

/-- L1 / L2d(c) (Group limit with chain weights): integer weights `w` on valid chains
    (normalizing to sum 1 via `totalWeight wc`) and `lam ≤ coverWeight wc u` for every
    `u ∈ group` imply `weightedKept + lam * limit ≤ totalWeight wc * T`. -/
theorem l1_weighted_group_bound {G : ExecGraph n} {dur lb start : Fin n → Nat} {T : Nat}
    (hSched : ValidSchedule G dur start T) {group : List (Fin n)} (hNd : group.Nodup)
    (hKept : ∀ u, u ∉ group → lb u ≤ dur u)
    {wc : List (Nat × List (Fin n))} (hCh : ∀ p ∈ wc, IsChain G.dep p.2)
    {lam limit : Nat} (hCover : ∀ u ∈ group, lam ≤ coverWeight wc u)
    (hLimit : limit ≤ listSum dur group) :
    weightedKept group lb wc + lam * limit ≤ totalWeight wc * T := by
  have hMain := weighted_sum_aux hSched hNd hKept wc hCh
  have hCov : lam * listSum dur group ≤ listSum (fun u => coverWeight wc u * dur u) group := by
    rw [mul_listSum]; exact listSum_mono_mem fun u hu => Nat.mul_le_mul_right (dur u) (hCover u hu)
  have hLim := Nat.mul_le_mul_left lam hLimit
  omega

/-- L1 whole-ns floor bound for positive total weight `0 < totalWeight wc`. -/
theorem l1_weighted_group_bound_floor {G : ExecGraph n} {dur lb start : Fin n → Nat} {T : Nat}
    (hSched : ValidSchedule G dur start T) {group : List (Fin n)} (hNd : group.Nodup)
    (hKept : ∀ u, u ∉ group → lb u ≤ dur u)
    {wc : List (Nat × List (Fin n))} (hCh : ∀ p ∈ wc, IsChain G.dep p.2)
    (_hWPos : 0 < totalWeight wc) {lam limit : Nat}
    (hCover : ∀ u ∈ group, lam ≤ coverWeight wc u) (hLimit : limit ≤ listSum dur group) :
    (weightedKept group lb wc + lam * limit) / totalWeight wc ≤ T :=
  Nat.div_le_of_le_mul (l1_weighted_group_bound hSched hNd hKept hCh hCover hLimit)

/-- L1(a) (Single covering chain): a chain containing duplicate-free `group` gives `kept + limit ≤ T`. -/
theorem l1_group_chain_bound {G : ExecGraph n} {dur lb start : Fin n → Nat} {T : Nat}
    (hSched : ValidSchedule G dur start T) {group c : List (Fin n)} (hNd : group.Nodup)
    (hKept : ∀ u, u ∉ group → lb u ≤ dur u) (hChain : IsChain G.dep c)
    (hAll : ∀ u ∈ group, u ∈ c) {limit : Nat} (hLimit : limit ≤ listSum dur group) :
    keptSum group lb c + limit ≤ T := by
  have h := l1_weighted_group_bound hSched hNd hKept (wc := [(1, c)])
    (fun p hp => by simp at hp; rw [hp]; exact hChain) (lam := 1) (limit := limit)
    (fun u hu => by simp [coverWeight, sumMap, hAll u hu]) hLimit
  simpa [weightedKept, totalWeight, sumMap] using h

/-- L1(b) (Order-free device rate limit): moving ≥ `B` bytes in any order at ≤ `R` per `unitNs`. -/
theorem l1_device_rate_order_free {actualBytes : Fin n → Nat} {xs : List (Fin n)}
    {B R unitNs T : Nat} (hBytes : B ≤ listSum actualBytes xs)
    (hCap : listSum actualBytes xs * unitNs ≤ R * T) :
    B * unitNs ≤ R * T := rule2_rate hBytes hCap

/-- L1(b) into L1(a): per-part rate ≤ `R` and ≥ `B` group bytes (any order) imply `B*unitNs ≤ R*∑dur`. -/
theorem l1_group_bytes_limit {actualBytes dur : Fin n → Nat} {group : List (Fin n)}
    {B R unitNs : Nat} (hBytes : B ≤ listSum actualBytes group)
    (hRate : ∀ u ∈ group, actualBytes u * unitNs ≤ R * dur u) :
    B * unitNs ≤ R * listSum dur group := by
  have hSum : listSum actualBytes group * unitNs ≤ R * listSum dur group := by
    clear hBytes; induction group with
    | nil => simp [listSum]
    | cons u r ih =>
        have := hRate u List.mem_cons_self; have := ih fun v hv => hRate v (List.mem_cons_of_mem u hv)
        simp only [listSum, Nat.add_mul, Nat.mul_add]; omega
  exact rule2_rate hBytes hSum

section CounterexamplesL1

/-- Counterexample for `hCover` (probe case 1: spread by recorded times): `g1=100` before parallel
    `g2=100` and `long=300`, limit `100`. Proportional spread claims `350` (`2*350 = 700`), violating
    covering on `g2`; setting `g1=0, g2=100` is a valid schedule with makespan `300 < 350`. -/
theorem l1_ce_spread_by_recorded :
    let G : ExecGraph 3 := ⟨fun u v => u.val = 0 ∧ (v.val = 1 ∨ v.val = 2), fun _ _ => False⟩
    let group : List (Fin 3) := [⟨0, by decide⟩, ⟨1, by decide⟩]
    let recDur : Fin 3 → Nat := fun u => if u.val = 2 then 300 else 100
    let dur : Fin 3 → Nat := fun u => if u.val = 0 then 0 else if u.val = 1 then 100 else 300
    let wc : List (Nat × List (Fin 3)) := [(2, [⟨0, by decide⟩, ⟨2, by decide⟩])]
    ValidSchedule G dur (fun _ => 0) 300 ∧ group.Nodup ∧ (∀ u, u ∉ group → recDur u ≤ dur u) ∧
    (∀ p ∈ wc, IsChain G.dep p.2) ∧ 100 ≤ listSum dur group ∧
    coverWeight wc ⟨1, by decide⟩ < 1 ∧ totalWeight wc * 300 < weightedKept group recDur wc + 1 * 100 := by
  dsimp only
  refine ⟨⟨fun ⟨u, _⟩ => by dsimp; split <;> (try split) <;> omega,
    fun {u v} h => by rcases u with ⟨u, _⟩; rcases v with ⟨v, _⟩; simp only at h ⊢; simp [h.1],
    fun h => False.elim h⟩, by decide,
    fun ⟨u, hu⟩ hNot => by
      dsimp at hNot ⊢; match u, hu with
      | 0, _ => exact False.elim (hNot List.mem_cons_self)
      | 1, _ => exact False.elim (hNot (List.mem_cons_of_mem _ List.mem_cons_self))
      | 2, _ => simp,
    fun p hp => by simp at hp; rw [hp]; exact ⟨⟨rfl, Or.inr rfl⟩, trivial⟩,
    by decide, by decide, by decide⟩

/-- Counterexamples for `hNd`, `hLimit`, `hCh`, and L1(b) `hRate`. -/
theorem l1_ce_other_hypotheses :
    let u0 : Fin 1 := ⟨0, by decide⟩
    let G1 : ExecGraph 1 := ⟨fun _ _ => False, fun _ _ => False⟩
    let G2 : ExecGraph 2 := ⟨fun _ _ => False, fun _ _ => False⟩
    let c2 : List (Fin 2) := [⟨0, by decide⟩, ⟨1, by decide⟩]
    (ValidSchedule G1 (fun _ => 50) (fun _ => 0) 50 ∧ ¬ [u0, u0].Nodup ∧
      100 ≤ listSum (fun _ => 50) [u0, u0] ∧ 50 < keptSum [u0, u0] (fun _ => 50) [u0] + 100) ∧
    (ValidSchedule G1 (fun _ => 50) (fun _ => 0) 50 ∧ ¬ (80 ≤ listSum (fun _ => 50) [u0]) ∧
      50 < keptSum [u0] (fun _ => 50) [u0] + 80) ∧
    (ValidSchedule G2 (fun _ => 50) (fun _ => 0) 50 ∧ ¬ IsChain G2.dep c2 ∧
      50 < keptSum [] (fun _ => 50) c2) ∧
    (¬ (100 * 1 ≤ 50 * 1) ∧ 1 < (100 * 1) / 50) :=
  ⟨⟨⟨fun _ => by decide, False.elim, False.elim⟩, by decide, by decide, by decide⟩,
   ⟨⟨fun _ => by decide, False.elim, False.elim⟩, by decide, by decide⟩,
   ⟨⟨fun _ => by decide, False.elim, False.elim⟩, fun ⟨h, _⟩ => h, by decide⟩, by decide⟩

end CounterexamplesL1

end Discover
