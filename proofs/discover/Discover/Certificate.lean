/-
  Stage 4: whole-number certificate checker `check : Cert → Bool` and kernel-verified
  soundness theorem (`check_sound`).
  - Small invented certificates (valid and tampered) are proved in Lean's kernel via `decide`.
  - Running the compiled CLI binary on a large file trusts Lean's compiler for that single
    evaluation (no `native_decide`).
-/
import Discover.Rule5
import Discover.Graph
import Discover.Rules
import Discover.GroupLimit

namespace Discover

structure CertStep where
  ns : Array Nat
  wChains : List (Nat × List Nat)
  lam : Nat := 0
  groupLimit : Nat := 0

/-- Exclusion certificate for one family of changed parts over `recordedSteps` steps. -/
structure Cert where
  nodes : Nat
  edges : List (Nat × Nat)
  order : List Nat
  changed : List Nat
  recordedSteps : Nat
  percent : Nat
  steps : Array CertStep

def Cert.graph (c : Cert) : ExecGraph c.nodes := ⟨fun u v => (u.val, v.val) ∈ c.edges, fun _ _ => False⟩
def Cert.family (c : Cert) : ChangeSet (Fin c.nodes) := fun u => u.val ∈ c.changed
def Cert.getStep (c : Cert) (hSz : c.steps.size = c.recordedSteps) (i : Fin c.recordedSteps) : CertStep :=
  c.steps[i.val]'(hSz.symm ▸ i.isLt)
def Cert.stepDur (c : Cert) (hSz : c.steps.size = c.recordedSteps)
    (i : Fin c.recordedSteps) (u : Fin c.nodes) : Nat := (c.getStep hSz i).ns[u.val]!

/-- Target speed: `+percent%` faster than `base`. -/
def targetRate (base : Rate) (percent : Nat) : Rate :=
  ⟨base.tokens * (100 + percent), base.timeNs * 100, Nat.mul_pos base.timePos (by decide)⟩

/-- Whole-run model of a certificate over `c.recordedSteps` steps: same graph, active
    changed parts free down to `0` ns, every other part at least its recorded time, and
    at most 1 accepted token per step. -/
noncomputable def Cert.toRunProblem (c : Cert)
    (hPos : 0 < c.recordedSteps) (hSz : c.steps.size = c.recordedSteps) :
    RunProblem c.nodes c.recordedSteps (Fin c.nodes) where
  graph _ := c.graph
  floor i A u := letI := Classical.propDecidable (A u); if A u then 0 else c.stepDur hSz i u
  tokenCap _ _ := 1
  stepsPos := hPos

def buildChangedAux : List Nat → Array Bool → Array Bool
  | [], a => a
  | c :: r, a => buildChangedAux r (a.setIfInBounds c true)
def buildChanged (n : Nat) (cs : List Nat) : Array Bool := buildChangedAux cs (Array.replicate n false)

def buildAdjAux (n : Nat) : List (Nat × Nat) → Array (List Nat) → Array (List Nat)
  | [], a => a
  | (u, v) :: r, a => buildAdjAux n r (if u < n then a.setIfInBounds u (v :: a[u]!) else a)
def buildAdj (n : Nat) (es : List (Nat × Nat)) : Array (List Nat) := buildAdjAux n es (Array.replicate n [])

def buildPre (n : Nat) (es : List (Nat × Nat)) : Array (List Nat) :=
  es.foldl (fun a e => if e.2 < n then a.setIfInBounds e.2 (e.1 :: a[e.2]!) else a) (Array.replicate n [])

/-- Compute earliest-start schedule along `order` and its makespan. -/
def stepStart (n : Nat) (pre : Array (List Nat)) (ord : List Nat) (ns : Array Nat) : Array Nat :=
  ord.foldl (fun st u =>
    st.setIfInBounds u (pre[u]!.foldl (fun m a => max m (st[a]! + ns[a]!)) 0)) (Array.replicate n 0)

def stepMakespanAux (st ns : Array Nat) : Nat → Nat → Nat
  | 0, acc => acc
  | k + 1, acc => stepMakespanAux st ns k (max acc (st[k]! + ns[k]!))
def stepMakespan (n : Nat) (st ns : Array Nat) : Nat := stepMakespanAux st ns n 0

def allWithin (st ns : Array Nat) (ms : Nat) : Nat → Bool
  | 0 => true
  | k + 1 => decide (st[k]! + ns[k]! ≤ ms) && allWithin st ns ms k

def allEdgesOk (es : List (Nat × Nat)) (st ns : Array Nat) : Bool :=
  es.all fun e => decide (st[e.1]! + ns[e.1]! ≤ st[e.2]!)

def chainOk (n : Nat) (adj : Array (List Nat)) : List Nat → Bool
  | [] => true
  | [u] => decide (u < n)
  | u :: v :: r => decide (u < n) && adj[u]!.any (· == v) && chainOk n adj (v :: r)

def stepChainSum (isCh : Array Bool) (ns : Array Nat) : List Nat → Nat
  | [] => 0
  | u :: r => (if isCh[u]! then 0 else ns[u]!) + stepChainSum isCh ns r

def nodupNat : List Nat → Bool
  | [] => true
  | u :: r => !r.any (· == u) && nodupNat r

def sumNodes (ns : Array Nat) : List Nat → Nat
  | [] => 0
  | u :: r => ns[u]! + sumNodes ns r

def totalWeightNat (wc : List (Nat × List Nat)) : Nat := sumMap Prod.fst wc
def coverWeightNat (wc : List (Nat × List Nat)) (u : Nat) : Nat :=
  sumMap (fun p => if p.2.any (· == u) then p.1 else 0) wc
def weightedKeptNat (isCh : Array Bool) (ns : Array Nat) (wc : List (Nat × List Nat)) : Nat :=
  sumMap (fun p => p.1 * stepChainSum isCh ns p.2) wc
def stepBoundNat (isCh : Array Bool) (s : CertStep) : Nat :=
  (weightedKeptNat isCh s.ns s.wChains + s.lam * s.groupLimit) / totalWeightNat s.wChains

def stepOk (n : Nat) (es : List (Nat × Nat)) (adj : Array (List Nat)) (changed : List Nat)
    (st : Array Nat) (ms : Nat) (s : CertStep) : Bool :=
  decide (s.ns.size = n) && decide (0 < ms) && allWithin st s.ns ms n && allEdgesOk es st s.ns &&
  decide (s.groupLimit ≤ sumNodes s.ns changed) && decide (0 < totalWeightNat s.wChains) &&
  s.wChains.all (fun p => chainOk n adj p.2) &&
  (s.lam == 0 || changed.all (fun u => decide (s.lam ≤ coverWeightNat s.wChains u)))

def checkStepsAux (c : Cert) (adj pre : Array (List Nat)) (isCh : Array Bool)
    (hSz : c.steps.size = c.recordedSteps) : List (Fin c.recordedSteps) → Option (Nat × Nat)
  | [] => some (0, 0)
  | i :: r =>
      let s := c.getStep hSz i
      let st := stepStart c.nodes pre c.order s.ns
      let ms := stepMakespan c.nodes st s.ns
      if stepOk c.nodes c.edges adj c.changed st ms s then
        match checkStepsAux c adj pre isCh hSz r with
        | none => none
        | some (tot, base) => some (stepBoundNat isCh s + tot, ms + base)
      else none

/-- Validate graph, earliest-start schedules, weighted chains, and group limits. -/
def checkSummary (c : Cert) : Option (Nat × Nat) :=
  if h : 0 < c.nodes ∧ 0 < c.recordedSteps ∧ c.steps.size = c.recordedSteps then
    if c.edges.all (fun e => decide (e.1 < c.nodes) && decide (e.2 < c.nodes)) &&
       c.changed.all (fun u => decide (u < c.nodes)) && nodupNat c.changed then
      checkStepsAux c (buildAdj c.nodes c.edges) (buildPre c.nodes c.edges)
        (buildChanged c.nodes c.changed) h.2.2 (List.finRange c.recordedSteps)
    else none
  else none

/-- Whole-number certificate checker: recomputes today's earliest-start total time and verifies
    the unchanged chain lower bounds strictly exclude `+c.percent%` over all `c.recordedSteps`. -/
def check (c : Cert) : Bool :=
  match checkSummary c with
  | some (tot, base) => decide (base * 100 < tot * (100 + c.percent))
  | none => false

private theorem getElem!_set {α : Type} [Inhabited α] (a : Array α) (i j : Nat) (v : α)
    (hj : j < a.size) : (a.setIfInBounds i v)[j]! = if i = j then v else a[j]! := by
  rw [getElem!_pos _ _ (by rw [Array.size_setIfInBounds]; exact hj),
      Array.getElem_setIfInBounds hj, getElem!_pos a j hj]

private theorem buildChangedAux_spec (n : Nat) :
    ∀ (cs : List Nat) (a : Array Bool), a.size = n →
      (buildChangedAux cs a).size = n ∧ ∀ u < n, (buildChangedAux cs a)[u]! = false → a[u]! = false ∧ u ∉ cs
  | [], a, h => ⟨h, fun _ _ hf => ⟨hf, by simp⟩⟩
  | c :: r, a, h => by
      have hs : (a.setIfInBounds c true).size = n := by rw [Array.size_setIfInBounds, h]
      rcases buildChangedAux_spec n r _ hs with ⟨hS, hSp⟩
      refine ⟨hS, fun u hu hf => ?_⟩
      rcases hSp u hu hf with ⟨ha, hnr⟩
      rw [getElem!_set a c u true (h ▸ hu)] at ha
      split at ha
      · cases ha
      · next hne => exact ⟨ha, fun hm => (List.mem_cons.mp hm).elim (fun e => hne e.symm) hnr⟩

private theorem buildChanged_spec {n u : Nat} {cs : List Nat} (hu : u < n)
    (hf : (buildChanged n cs)[u]! = false) : u ∉ cs :=
  ((buildChangedAux_spec n cs _ Array.size_replicate).2 u hu hf).2

private theorem buildAdjAux_spec (n : Nat) (E : List (Nat × Nat)) :
    ∀ (es : List (Nat × Nat)) (a : Array (List Nat)),
      a.size = n → (∀ e ∈ es, e ∈ E) → (∀ x < n, ∀ y ∈ a[x]!, (x, y) ∈ E) →
      (buildAdjAux n es a).size = n ∧ ∀ x < n, ∀ y ∈ (buildAdjAux n es a)[x]!, (x, y) ∈ E
  | [], a, h, _, hi => ⟨h, hi⟩
  | (u, v) :: r, a, h, hSub, hi => by
      have hR : ∀ e ∈ r, e ∈ E := fun e he => hSub e (List.mem_cons_of_mem _ he)
      dsimp only [buildAdjAux]; split
      · have hs : (a.setIfInBounds u (v :: a[u]!)).size = n := by rw [Array.size_setIfInBounds, h]
        refine buildAdjAux_spec n E r _ hs hR fun x hx y hy => ?_
        rw [getElem!_set a u x _ (h ▸ hx)] at hy
        split at hy
        · next heq => subst heq; exact (List.mem_cons.mp hy).elim (fun e => e ▸ hSub (u, v) List.mem_cons_self) (hi u hx y)
        · exact hi x hx y hy
      · exact buildAdjAux_spec n E r a h hR hi

theorem buildAdj_spec {n a b : Nat} {E : List (Nat × Nat)} (ha : a < n) (hb : b ∈ (buildAdj n E)[a]!) :
    (a, b) ∈ E := by
  refine (buildAdjAux_spec n E E _ Array.size_replicate (fun _ h => h) ?_).2 a ha b hb
  intro x hx y hy
  rw [getElem!_pos _ _ (by rw [Array.size_replicate]; exact hx), Array.getElem_replicate] at hy; cases hy

private theorem allWithin_spec {st ns : Array Nat} {ms : Nat} :
    ∀ {k : Nat}, allWithin st ns ms k = true → ∀ u < k, st[u]! + ns[u]! ≤ ms
  | 0, _, _, hu => False.elim (Nat.not_lt_zero _ hu)
  | k + 1, h, u, hu => by
      simp only [allWithin, Bool.and_eq_true, decide_eq_true_eq] at h
      exact (Nat.lt_succ_iff_lt_or_eq.mp hu).elim (allWithin_spec h.2 u) (fun e => e ▸ h.1)

def toFinChain (n : Nat) : List Nat → List (Fin n)
  | [] => []
  | u :: r => if h : u < n then ⟨u, h⟩ :: toFinChain n r else []

def toFinWChains (n : Nat) : List (Nat × List Nat) → List (Nat × List (Fin n))
  | [] => []
  | (w, ch) :: r => (w, toFinChain n ch) :: toFinWChains n r

/-- Version `x` obeys each step's group lower bound (trivially true when `groupLimit = 0`). -/
def Cert.respectsLimits (c : Cert) (hSz : c.steps.size = c.recordedSteps)
    (x : RunVersion c.nodes c.recordedSteps (Fin c.nodes)) : Prop :=
  ∀ i : Fin c.recordedSteps, (c.getStep hSz i).groupLimit ≤ listSum (x.dur i) (toFinChain c.nodes c.changed)

theorem mem_toFinChain_iff {n : Nat} :
    ∀ {xs : List Nat}, (∀ a ∈ xs, a < n) → ∀ {v : Fin n}, v ∈ toFinChain n xs ↔ v.val ∈ xs
  | [], _, _ => by simp [toFinChain]
  | a :: r, hLt, v => by
      have ha : a < n := hLt a List.mem_cons_self
      have hr := mem_toFinChain_iff (xs := r) (fun b hb => hLt b (List.mem_cons_of_mem a hb)) (v := v)
      simp only [toFinChain, ha, ↓reduceDIte, List.mem_cons, hr, Fin.ext_iff]

theorem toFinChain_nodup {n : Nat} :
    ∀ {xs : List Nat}, (∀ a ∈ xs, a < n) → nodupNat xs = true → (toFinChain n xs).Nodup
  | [], _, _ => List.nodup_nil
  | a :: r, hLt, hNd => by
      have ha : a < n := hLt a List.mem_cons_self
      have hLtR : ∀ b ∈ r, b < n := fun b hb => hLt b (List.mem_cons_of_mem a hb)
      simp only [nodupNat, Bool.and_eq_true, Bool.not_eq_true'] at hNd
      simp only [toFinChain, ha, ↓reduceDIte, List.nodup_cons]
      refine ⟨fun hm => ?_, toFinChain_nodup hLtR hNd.2⟩
      have hInR : a ∈ r := (mem_toFinChain_iff hLtR).mp hm
      have hAny : r.any (· == a) = true := List.any_eq_true.mpr ⟨a, hInR, by simp⟩
      rw [hAny] at hNd; cases hNd.1

theorem sumNodes_eq {n : Nat} (ns : Array Nat) :
    ∀ {xs : List Nat}, (∀ a ∈ xs, a < n) → sumNodes ns xs = listSum (fun v : Fin n => ns[v.val]!) (toFinChain n xs)
  | [], _ => rfl
  | a :: r, hLt => by
      have ha : a < n := hLt a List.mem_cons_self
      simp only [sumNodes, toFinChain, ha, ↓reduceDIte, listSum]
      rw [sumNodes_eq ns fun b hb => hLt b (List.mem_cons_of_mem a hb)]

theorem chainOk_all_lt {n : Nat} {adj : Array (List Nat)} :
    ∀ {xs : List Nat}, chainOk n adj xs = true → ∀ a ∈ xs, a < n
  | [], _, _, h => nomatch h
  | [u], h, a, ha => by simp at ha; subst ha; exact of_decide_eq_true h
  | u :: v :: r, h, a, ha => by
      simp only [chainOk, Bool.and_eq_true, decide_eq_true_eq] at h
      exact (List.mem_cons.mp ha).elim (fun e => e ▸ h.1.1) (chainOk_all_lt h.2 a)

private theorem chainOk_spec {c : Cert} {adj : Array (List Nat)} {isCh : Array Bool}
    {ns : Array Nat} {lb : Fin c.nodes → Nat}
    (hChLt : ∀ a ∈ c.changed, a < c.nodes)
    (hIsCh : ∀ u < c.nodes, isCh[u]! = false → u ∉ c.changed)
    (hAdj : ∀ a < c.nodes, ∀ b ∈ adj[a]!, (a, b) ∈ c.edges)
    (hLb : ∀ u : Fin c.nodes, isCh[u.val]! = false → ns[u.val]! ≤ lb u) :
    ∀ xs : List Nat, chainOk c.nodes adj xs = true →
      IsChain c.graph.dep (toFinChain c.nodes xs) ∧
      stepChainSum isCh ns xs ≤ keptSum (toFinChain c.nodes c.changed) lb (toFinChain c.nodes xs)
  | [], _ => ⟨trivial, Nat.le_refl 0⟩
  | [u], h => by
      have hu : u < c.nodes := of_decide_eq_true h
      simp only [toFinChain, hu, ↓reduceDIte, IsChain, stepChainSum, keptSum, listSum]
      refine ⟨trivial, ?_⟩
      cases hc : isCh[u]!
      · simp only [Bool.false_eq_true, ↓reduceIte]
        have hNot : ⟨u, hu⟩ ∉ toFinChain c.nodes c.changed := fun hm =>
          (hIsCh u hu hc) ((mem_toFinChain_iff hChLt).mp hm)
        simp [hNot, hLb ⟨u, hu⟩ hc]
      · simp
  | u :: v :: r, h => by
      simp only [chainOk, Bool.and_eq_true, decide_eq_true_eq] at h
      rcases h with ⟨⟨hu, hAny⟩, hR⟩
      have hv : v < c.nodes := chainOk_all_lt hR v List.mem_cons_self
      rcases List.any_eq_true.mp hAny with ⟨w, hw, hwe⟩
      rcases chainOk_spec hChLt hIsCh hAdj hLb (v :: r) hR with ⟨hCR, hSR⟩
      simp only [toFinChain, hu, hv, ↓reduceDIte, stepChainSum, keptSum, listSum] at hCR hSR ⊢
      refine ⟨⟨hAdj u hu v (beq_iff_eq.mp hwe ▸ hw), hCR⟩, ?_⟩
      cases hc : isCh[u]!
      · simp only [Bool.false_eq_true, ↓reduceIte]
        have hNot : ⟨u, hu⟩ ∉ toFinChain c.nodes c.changed := fun hm =>
          (hIsCh u hu hc) ((mem_toFinChain_iff hChLt).mp hm)
        simp only [hNot, ↓reduceIte]; exact Nat.add_le_add (hLb ⟨u, hu⟩ hc) hSR
      · simp only [↓reduceIte, Nat.zero_add]; exact Nat.le_trans hSR (Nat.le_add_left _ _)

private theorem totalWeight_toFin {n : Nat} :
    ∀ wc : List (Nat × List Nat), totalWeight (toFinWChains n wc) = totalWeightNat wc
  | [] => rfl
  | (w, _) :: r => by
      change w + totalWeight (toFinWChains n r) = w + totalWeightNat r
      rw [totalWeight_toFin r]

private theorem coverWeightNat_le {n : Nat} {adj : Array (List Nat)} (v : Fin n) :
    ∀ {wc : List (Nat × List Nat)}, wc.all (fun p => chainOk n adj p.2) = true →
      coverWeightNat wc v.val ≤ coverWeight (toFinWChains n wc) v
  | [], _ => Nat.le_refl 0
  | (w, ch) :: r, hAll => by
      simp only [List.all_cons, Bool.and_eq_true] at hAll
      have ih := coverWeightNat_le v hAll.2
      simp only [coverWeightNat, coverWeight, toFinWChains, sumMap]
      refine Nat.add_le_add ?_ ih
      cases ha : ch.any (· == v.val)
      · simp
      · rcases List.any_eq_true.mp ha with ⟨a, ham, hae⟩
        have hIn : v ∈ toFinChain n ch :=
          (mem_toFinChain_iff (chainOk_all_lt hAll.1)).mpr (beq_iff_eq.mp hae ▸ ham)
        simp [hIn]

private theorem wChains_spec {c : Cert} {adj : Array (List Nat)} {isCh : Array Bool}
    {ns : Array Nat} {lb : Fin c.nodes → Nat}
    (hChLt : ∀ a ∈ c.changed, a < c.nodes)
    (hIsCh : ∀ u < c.nodes, isCh[u]! = false → u ∉ c.changed)
    (hAdj : ∀ a < c.nodes, ∀ b ∈ adj[a]!, (a, b) ∈ c.edges)
    (hLb : ∀ u : Fin c.nodes, isCh[u.val]! = false → ns[u.val]! ≤ lb u) :
    ∀ {wc : List (Nat × List Nat)}, wc.all (fun p => chainOk c.nodes adj p.2) = true →
      (∀ p ∈ toFinWChains c.nodes wc, IsChain c.graph.dep p.2) ∧
      weightedKeptNat isCh ns wc ≤ weightedKept (toFinChain c.nodes c.changed) lb (toFinWChains c.nodes wc)
  | [], _ => ⟨(fun _ h => nomatch h), Nat.le_refl 0⟩
  | (w, ch) :: r, hAll => by
      simp only [List.all_cons, Bool.and_eq_true] at hAll
      rcases chainOk_spec hChLt hIsCh hAdj hLb ch hAll.1 with ⟨hC, hK⟩
      rcases wChains_spec hChLt hIsCh hAdj hLb hAll.2 with ⟨hCR, hKR⟩
      refine ⟨fun p hp => (List.mem_cons.mp hp).elim (fun e => e ▸ hC) (hCR p), ?_⟩
      simp only [weightedKeptNat, weightedKept, toFinWChains, sumMap]
      exact Nat.add_le_add (Nat.mul_le_mul_left w hK) hKR

private theorem checkStepsAux_spec (c : Cert) (adj pre : Array (List Nat)) (isCh : Array Bool)
    (hSz : c.steps.size = c.recordedSteps) :
    ∀ (xs : List (Fin c.recordedSteps)) {tot base : Nat},
      checkStepsAux c adj pre isCh hSz xs = some (tot, base) →
      (∀ i ∈ xs, stepOk c.nodes c.edges adj c.changed (stepStart c.nodes pre c.order (c.getStep hSz i).ns)
        (stepMakespan c.nodes (stepStart c.nodes pre c.order (c.getStep hSz i).ns)
          (c.getStep hSz i).ns) (c.getStep hSz i) = true) ∧
      tot = sumMap (fun i => stepBoundNat isCh (c.getStep hSz i)) xs ∧
      base = sumMap (fun i => stepMakespan c.nodes (stepStart c.nodes pre c.order (c.getStep hSz i).ns)
        (c.getStep hSz i).ns) xs
  | [], _, _, h => by cases h; exact ⟨(fun _ hm => nomatch hm), rfl, rfl⟩
  | i :: r, _, _, h => by
      dsimp only [checkStepsAux] at h; split at h
      · next hOk =>
          cases hR : checkStepsAux c adj pre isCh hSz r with
          | none => rw [hR] at h; cases h
          | some p =>
              rw [hR] at h; cases h
              rcases checkStepsAux_spec c adj pre isCh hSz r hR with ⟨hA, hT, hB⟩
              exact ⟨fun j hj => (List.mem_cons.mp hj).elim (fun e => e ▸ hOk) (hA j),
                     by simp [sumMap, hT], by simp [sumMap, hB]⟩
      · cases h

/-- Main Stage 4 + L1 soundness theorem: if `check c = true`, then today's earliest-start
    schedule is feasible and satisfies every step's group limit, and no feasible version in
    `c.family` obeying `c.respectsLimits` reaches `+c.percent%` faster than `today`. -/
theorem check_sound {c : Cert} (hCheck : check c = true) :
    ∃ (hPos : 0 < c.recordedSteps) (hSz : c.steps.size = c.recordedSteps)
      (today : RunVersion c.nodes c.recordedSteps (Fin c.nodes)),
      let P := c.toRunProblem hPos hSz
      Feasible P.toProblem EmptySet today ∧ c.respectsLimits hSz today ∧
      (∀ i u, today.dur i u = c.stepDur hSz i u) ∧
      ∀ x, Feasible P.toProblem c.family x → c.respectsLimits hSz x →
        ¬ (targetRate (P.toProblem.speed EmptySet today) c.percent ≤ P.toProblem.speed c.family x) := by
  unfold check at hCheck
  cases hSum : checkSummary c with
  | none => rw [hSum] at hCheck; cases hCheck
  | some p =>
      rcases p with ⟨tot, base⟩; rw [hSum] at hCheck
      have hCmp : base * 100 < tot * (100 + c.percent) := of_decide_eq_true hCheck
      unfold checkSummary at hSum; split at hSum
      · next hHdr =>
          rcases hHdr with ⟨_, hPos, hSz⟩; split at hSum
          · next hMeta =>
            simp only [Bool.and_eq_true, List.all_eq_true, decide_eq_true_eq] at hMeta
            have hChLt : ∀ a ∈ c.changed, a < c.nodes := hMeta.1.2
            have hGrpNd : (toFinChain c.nodes c.changed).Nodup := toFinChain_nodup hChLt hMeta.2
            let adj := buildAdj c.nodes c.edges; let pre := buildPre c.nodes c.edges
            let isCh := buildChanged c.nodes c.changed
            rcases checkStepsAux_spec c adj pre isCh hSz (List.finRange c.recordedSteps) hSum with ⟨hAll, hT, hB⟩
            have hPart : ∀ i : Fin c.recordedSteps,
                let s := c.getStep hSz i; let st := stepStart c.nodes pre c.order s.ns
                let ms := stepMakespan c.nodes st s.ns
                0 < ms ∧ allWithin st s.ns ms c.nodes = true ∧ allEdgesOk c.edges st s.ns = true ∧
                s.groupLimit ≤ sumNodes s.ns c.changed ∧ 0 < totalWeightNat s.wChains ∧
                s.wChains.all (fun p => chainOk c.nodes adj p.2) = true ∧
                (s.lam = 0 ∨ ∀ u ∈ c.changed, s.lam ≤ coverWeightNat s.wChains u) := by
              intro i; have h := hAll i (List.mem_finRange i)
              simp only [stepOk, Bool.and_eq_true, Bool.or_eq_true, beq_iff_eq,
                List.all_eq_true, decide_eq_true_eq] at h
              exact ⟨h.1.1.1.1.1.1.2, h.1.1.1.1.1.2, h.1.1.1.1.2, h.1.1.1.2, h.1.1.2,
                List.all_eq_true.mpr h.1.2, h.2⟩
            let today : RunVersion c.nodes c.recordedSteps (Fin c.nodes) :=
              ⟨EmptySet, fun i u => c.stepDur hSz i u,
               fun i u => (stepStart c.nodes pre c.order (c.getStep hSz i).ns)[u.val]!,
               fun i => stepMakespan c.nodes (stepStart c.nodes pre c.order (c.getStep hSz i).ns) (c.getStep hSz i).ns,
               fun i => (hPart i).1, fun _ => 1⟩
            refine ⟨hPos, hSz, today, ?_, fun i => ?_, fun _ _ => rfl, ?_⟩
            · refine ⟨fun i => ?_, fun _ h => False.elim h⟩
              have hE : Inter EmptySet (EmptySet : ChangeSet (Fin c.nodes)) = EmptySet :=
                funext fun _ => propext ⟨fun ⟨h, _⟩ => h, False.elim⟩
              refine ⟨⟨fun u => allWithin_spec (hPart i).2.1 u.val u.isLt,
                fun {u v} hd => of_decide_eq_true (List.all_eq_true.mp (hPart i).2.2.1 (u.val, v.val) hd),
                False.elim⟩, fun u => ?_, Nat.le_refl 1⟩
              change (c.toRunProblem hPos hSz).floor i (Inter EmptySet EmptySet) u ≤ c.stepDur hSz i u
              rw [hE]; simp [Cert.toRunProblem, EmptySet]
            · change (c.getStep hSz i).groupLimit ≤
                listSum (fun v => (c.getStep hSz i).ns[v.val]!) (toFinChain c.nodes c.changed)
              rw [← sumNodes_eq (c.getStep hSz i).ns hChLt]; exact (hPart i).2.2.2.1
            · intro x hx hLim
              let P := c.toRunProblem hPos hSz
              have hTotPos : 0 < tot := Nat.pos_of_ne_zero fun h0 => by
                rw [h0, Nat.zero_mul] at hCmp; exact Nat.not_lt_zero _ hCmp
              have hStepLb : ∀ i : Fin c.recordedSteps, stepBoundNat isCh (c.getStep hSz i) ≤ x.makespan i := by
                intro i
                rcases hx.1 i with ⟨hSched, hFl, _⟩
                have hKept : ∀ u : Fin c.nodes, u ∉ toFinChain c.nodes c.changed → c.stepDur hSz i u ≤ x.dur i u := by
                  intro u hNot
                  have hNA : ¬ Inter c.family x.used u := fun h => hNot ((mem_toFinChain_iff hChLt).mpr h.1)
                  have hf := hFl u
                  simp only [RunProblem.stepProblem, RunVersion.atStep, Cert.toRunProblem, hNA, ↓reduceIte] at hf
                  exact hf
                have hW := wChains_spec (ns := (c.getStep hSz i).ns) (lb := c.stepDur hSz i)
                  hChLt (fun _ hu hf => buildChanged_spec hu hf)
                  (fun _ ha _ hb => buildAdj_spec ha hb) (fun _ _ => Nat.le_refl _) (hPart i).2.2.2.2.2.1
                have hCov : ∀ u ∈ toFinChain c.nodes c.changed,
                    (c.getStep hSz i).lam ≤ coverWeight (toFinWChains c.nodes (c.getStep hSz i).wChains) u := by
                  intro u hu
                  rcases (hPart i).2.2.2.2.2.2 with h0 | hC
                  · rw [h0]; exact Nat.zero_le _
                  · exact Nat.le_trans (hC u.val ((mem_toFinChain_iff hChLt).mp hu))
                      (coverWeightNat_le u (hPart i).2.2.2.2.2.1)
                have hWPos : 0 < totalWeight (toFinWChains c.nodes (c.getStep hSz i).wChains) := by
                  rw [totalWeight_toFin]; exact (hPart i).2.2.2.2.1
                have hNum : weightedKeptNat isCh (c.getStep hSz i).ns (c.getStep hSz i).wChains +
                    (c.getStep hSz i).lam * (c.getStep hSz i).groupLimit ≤
                    weightedKept (toFinChain c.nodes c.changed) (c.stepDur hSz i)
                      (toFinWChains c.nodes (c.getStep hSz i).wChains) +
                    (c.getStep hSz i).lam * (c.getStep hSz i).groupLimit :=
                  Nat.add_le_add_right hW.2 _
                have hDiv : stepBoundNat isCh (c.getStep hSz i) ≤
                    (weightedKept (toFinChain c.nodes c.changed) (c.stepDur hSz i)
                      (toFinWChains c.nodes (c.getStep hSz i).wChains) +
                    (c.getStep hSz i).lam * (c.getStep hSz i).groupLimit) /
                    totalWeight (toFinWChains c.nodes (c.getStep hSz i).wChains) := by
                  rw [totalWeight_toFin]; exact Nat.div_le_div_right hNum
                exact Nat.le_trans hDiv (l1_weighted_group_bound_floor hSched hGrpNd hKept hW.1 hWPos hCov (hLim i))
              have hBnd : P.toProblem.speed c.family x ≤
                  Rate.mk (sumFin (fun _ : Fin c.recordedSteps => 1)) tot hTotPos := by
                have hR := rule3_run (List.finRange c.recordedSteps) x.tokens x.makespan (fun _ => 1)
                  (fun i => stepBoundNat isCh (c.getStep hSz i))
                  (fun i _ => (hx.1 i).2.2) (fun i _ => hStepLb i)
                  (sumFin_pos hPos x.makespanPos) (hT ▸ hTotPos)
                exact Rate.le_trans hR (Rate.mono (Nat.le_refl _) (Nat.le_of_eq hT))
              have hStrict : Rate.mk (sumFin (fun _ : Fin c.recordedSteps => 1)) tot hTotPos <
                  targetRate (P.toProblem.speed EmptySet today) c.percent := by
                show sumFin (fun _ : Fin c.recordedSteps => 1) * (sumFin today.makespan * 100) <
                  sumFin (fun _ : Fin c.recordedSteps => 1) * (100 + c.percent) * tot
                have hBT : sumFin today.makespan = base := hB.symm
                rw [hBT, Nat.mul_assoc, Nat.mul_comm (100 + c.percent) tot]
                exact Nat.mul_lt_mul_of_pos_left hCmp (sumFin_pos hPos fun _ => Nat.zero_lt_one)
              exact Rate.not_le_of_lt (Rate.le_lt_trans hBnd hStrict)
          · cases hSum
      · cases hSum

section InventedKernelTests

/-- Small 3-node, 2-step invented certificate (`0 → 1 → 2`, node 1 free, +5% excluded:
    unchanged chain sums to 192 vs today 200; `192 * 105 = 20160 > 20000`). -/
def smallCert : Cert :=
  ⟨3, [(0, 1), (1, 2)], [0, 1, 2], [1], 2, 5,
    #[⟨#[50, 4, 46], [(1, [0, 1, 2])], 0, 0⟩, ⟨#[48, 4, 48], [(1, [0, 1, 2])], 0, 0⟩]⟩

theorem smallCert_valid : check smallCert = true := by decide
theorem smallCert_tamper_time_raised :
    check { smallCert with steps := #[⟨#[50, 14, 46], [(1, [0, 1, 2])], 0, 0⟩, ⟨#[48, 4, 48], [(1, [0, 1, 2])], 0, 0⟩] } = false := by decide
theorem smallCert_tamper_link_missing :
    check { smallCert with steps := #[⟨#[50, 4, 46], [(1, [0, 2])], 0, 0⟩, ⟨#[48, 4, 48], [(1, [0, 1, 2])], 0, 0⟩] } = false := by decide
theorem smallCert_tamper_step_left_out :
    check { smallCert with steps := #[⟨#[50, 4, 46], [(1, [0, 1, 2])], 0, 0⟩] } = false := by decide
theorem smallCert_tamper_target_too_low :
    check { smallCert with percent := 3 } = false := by decide
theorem smallCert_tamper_changed_counted :
    check { smallCert with changed := [0, 1] } = false := by decide

/-- Small weighted group-limit cert: `0→1`, `2→3`, group `[1,3]` (limit 30, today 60),
    weights `[(1,[0,1]), (1,[2,3])]`, `lam=1` -> bound `(40+40+30)/2 = 55`: +10% excluded, +5% open. -/
def smallWeightedCert : Cert :=
  ⟨4, [(0, 1), (2, 3)], [0, 2, 1, 3], [1, 3], 1, 10, #[⟨#[40, 20, 40, 20], [(1, [0, 1]), (1, [2, 3])], 1, 30⟩]⟩

theorem smallWeightedCert_valid : check smallWeightedCert = true := by decide
theorem smallWeightedCert_open_5pct : check { smallWeightedCert with percent := 5 } = false := by decide
theorem smallWeightedCert_forged_lam :
    check { smallWeightedCert with steps := #[⟨#[40, 20, 40, 20], [(1, [0, 1]), (1, [2, 3])], 2, 30⟩] } = false := by decide
theorem smallWeightedCert_forged_probe1_uncovered :
    check ⟨3, [(0, 1), (0, 2)], [0, 1, 2], [0, 1], 1, 25, #[⟨#[100, 100, 300], [(2, [0, 2])], 1, 100⟩]⟩ = false := by decide
theorem smallWeightedCert_forged_dup_group :
    check { smallWeightedCert with changed := [1, 1] } = false := by decide
theorem smallWeightedCert_forged_limit_above_today :
    check { smallWeightedCert with steps := #[⟨#[40, 20, 40, 20], [(1, [0, 1]), (1, [2, 3])], 1, 50⟩] } = false := by decide

end InventedKernelTests

end Discover
