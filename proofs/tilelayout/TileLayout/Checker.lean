import TileLayout.Spec
import TileLayout.Grid

namespace TileLayout

structure LdsWWrite where
  prov     : Prov
  slotN    : Nat
  slotK    : Nat
  code     : CodeSite
  optScale : Option ScaleSite
  isZero   : Bool
  deriving DecidableEq, Repr, BEq

structure LdsScWrite where
  prov   : Prov
  slot   : Nat
  scale  : ScaleSite
  isZero : Bool
  deriving DecidableEq, Repr, BEq

structure LdsRead where
  prov   : Prov
  outN   : Nat
  actK   : Nat
  wSlotN : Nat
  wSlotK : Nat
  scSlot : Option Nat
  deriving DecidableEq, Repr, BEq

inductive TileSource where
  | direct (accesses : List Access)
  | lds (wRows wCols scLen : Nat)
        (wWrites : List LdsWWrite)
        (scWrites : List LdsScWrite)
        (reads : List LdsRead)
  deriving DecidableEq, Repr, BEq

structure TileGridSpec where
  N            : Nat
  K            : Nat
  TN           : Nat
  TK           : Nat
  GN           : Nat
  GK           : Nat
  quant        : QuantKind
  physBufBytes : Nat
  maxPhysByte  : Nat
  interior     : TileSource
  tailN        : TileSource
  tailK        : TileSource
  tailNK       : TileSource
  deriving DecidableEq, Repr, BEq

inductive Violation where
  | invalidTileDim (TN TK rowPeriod kPeriod : Nat)
  | physOutOfBounds (maxPhysByte physBufBytes : Nat)
  | outOfBounds (prov : Prov) (outN actK N K : Nat)
  | swappedLane (prov : Prov) (outN actK : Nat) (got expected : CodeSite)
  | wrongScale (prov : Prov) (outN actK : Nat) (got expected : ScaleSite)
  | duplicateRead (outN actK : Nat) (first second : Prov)
  | droppedTail (outN actK : Nat)
  | ldsConflict (kind : String) (slotA slotB : Nat) (first second : Prov)
  | ldsUninit (kind : String) (prov : Prov) (slotA slotB : Nat)
  deriving DecidableEq, Repr, BEq

def resolveSource : TileSource → Except Violation (List Access)
  | .direct L => .ok L
  | .lds wRows wCols scLen wWrites scWrites reads => do
      let mut wArr : Array (Option LdsWWrite) := Array.replicate (wRows * wCols) none
      for w in wWrites do
        if w.slotN < wRows ∧ w.slotK < wCols then
          let idx := w.slotN * wCols + w.slotK
          if hidx : idx < wArr.size then
            match wArr[idx] with
            | some prev => throw (.ldsConflict "weight" w.slotN w.slotK prev.prov w.prov)
            | none => wArr := wArr.set idx (some w)
          else
            throw (.ldsUninit "weight_oob" w.prov w.slotN w.slotK)
        else
          throw (.ldsUninit "weight_oob" w.prov w.slotN w.slotK)
      let mut scArr : Array (Option LdsScWrite) := Array.replicate scLen none
      for s in scWrites do
        if h : s.slot < scArr.size then
          match scArr[s.slot] with
          | some prev => throw (.ldsConflict "scale" s.slot 0 prev.prov s.prov)
          | none => scArr := scArr.set s.slot (some s)
        else
          throw (.ldsUninit "scale_oob" s.prov s.slot 0)
      let mut out : Array Access := #[]
      for r in reads do
        if h : r.wSlotN < wRows ∧ r.wSlotK < wCols then
          let idx := r.wSlotN * wCols + r.wSlotK
          match wArr[idx]? with
          | none | some none => throw (.ldsUninit "weight" r.prov r.wSlotN r.wSlotK)
          | some (some w) =>
            match r.scSlot with
            | some si =>
              match scArr[si]? with
              | none | some none => throw (.ldsUninit "scale" r.prov si 0)
              | some (some s) =>
                if !(w.isZero || s.isZero) then
                  out := out.push { prov := r.prov, outN := r.outN, actK := r.actK,
                                    code := w.code, scale := s.scale }
            | none =>
              if !w.isZero then
                match w.optScale with
                | some sc =>
                  out := out.push { prov := r.prov, outN := r.outN, actK := r.actK,
                                    code := w.code, scale := sc }
                | none => throw (.ldsUninit "scale" r.prov r.wSlotN r.wSlotK)
        else
          throw (.ldsUninit "weight" r.prov r.wSlotN r.wSlotK)
      return out.toList

private def scanMissing (K : Nat) (arr : Array (Option Prov)) (i : Nat) :
    Nat → Except Violation Unit
  | 0 => .ok ()
  | fuel + 1 =>
    if h : i < arr.size then
      match arr[i] with
      | none => .error (.droppedTail (i / K) (i % K))
      | some _ => scanMissing K arr (i + 1) fuel
    else
      .ok ()

private theorem scanMissing_sound (K : Nat) (arr : Array (Option Prov)) :
    ∀ fuel i, scanMissing K arr i fuel = .ok () →
      ∀ j (hj : j < arr.size), i ≤ j → j < i + fuel → arr[j] ≠ none
  | 0, _, _, _, _, hle, hlt => by omega
  | fuel + 1, i, hok, j, hj, hle, hlt => by
    unfold scanMissing at hok
    split at hok
    · next hi =>
      cases hcell : arr[i] with
      | none => simp [hcell] at hok
      | some p =>
        simp [hcell] at hok
        by_cases heq : j = i
        · subst heq; simp [hcell]
        · exact scanMissing_sound K arr fuel (i + 1) hok j hj (by omega) (by omega)
    · omega

private theorem idx_lt (N K n k : Nat) (hn : n < N) (hk : k < K) : n * K + k < N * K := by
  have h1 : (n + 1) * K ≤ N * K := Nat.mul_le_mul_right K hn
  rw [Nat.add_mul, Nat.one_mul] at h1
  omega

private def checkGo (N K : Nat) (Q : QuantKind) :
    List Access → Array (Option Prov) → Except Violation Unit
  | [], arr => scanMissing K arr 0 arr.size
  | a :: rest, arr =>
    if a.outN < N ∧ a.actK < K then
      if a.code ≠ Q.refCode a.outN a.actK then
        .error (.swappedLane a.prov a.outN a.actK a.code (Q.refCode a.outN a.actK))
      else if a.scale ≠ Q.refScale a.outN a.actK then
        .error (.wrongScale a.prov a.outN a.actK a.scale (Q.refScale a.outN a.actK))
      else if hidx : a.outN * K + a.actK < arr.size then
        match arr[a.outN * K + a.actK] with
        | some prev => .error (.duplicateRead a.outN a.actK prev a.prov)
        | none => checkGo N K Q rest (arr.set (a.outN * K + a.actK) (some a.prov))
      else
        .error (.outOfBounds a.prov a.outN a.actK N K)
    else
      .error (.outOfBounds a.prov a.outN a.actK N K)

private theorem checkGo_sound (N K : Nat) (Q : QuantKind) (L : List Access)
    (arr : Array (Option Prov)) (hsz : arr.size = N * K)
    (hok : checkGo N K Q L arr = .ok ()) :
    (∀ a ∈ L, a.outN < N ∧ a.actK < K ∧
      a.code = Q.refCode a.outN a.actK ∧ a.scale = Q.refScale a.outN a.actK) ∧
    (∀ n (hn : n < N) k (hk : k < K),
      (arr[n * K + k]'(by rw [hsz]; exact idx_lt N K n k hn hk) = none → countAt L n k = 1) ∧
      (arr[n * K + k]'(by rw [hsz]; exact idx_lt N K n k hn hk) ≠ none → countAt L n k = 0)) := by
  induction L generalizing arr with
  | nil =>
    refine ⟨by simp, fun n hn k hk => ?_⟩
    have hj : n * K + k < arr.size := by rw [hsz]; exact idx_lt N K n k hn hk
    have hne := scanMissing_sound K arr arr.size 0 hok (n * K + k) hj (Nat.zero_le _) (by omega)
    exact ⟨fun h => absurd h hne, fun _ => rfl⟩
  | cons a rest ih =>
    unfold checkGo at hok
    split at hok
    · next hbnd =>
      split at hok
      · cases hok
      · next hcode =>
        split at hok
        · cases hok
        · next hscale =>
          split at hok
          · next hidx =>
            cases hcell : arr[a.outN * K + a.actK] with
            | some prev => simp [hcell] at hok
            | none =>
              simp [hcell] at hok
              have hsz' : (arr.set (a.outN * K + a.actK) (some a.prov)).size = N * K := by
                simpa [Array.size_set] using hsz
              rcases ih _ hsz' hok with ⟨hrest, hcnt⟩
              have hcode_eq : a.code = Q.refCode a.outN a.actK := Classical.byContradiction hcode
              have hscale_eq : a.scale = Q.refScale a.outN a.actK := Classical.byContradiction hscale
              refine ⟨?_, ?_⟩
              · intro x hx
                rcases List.mem_cons.mp hx with rfl | hx'
                · exact ⟨hbnd.1, hbnd.2, hcode_eq, hscale_eq⟩
                · exact hrest x hx'
              · intro n hn k hk
                rcases hcnt n hn k hk with ⟨hnone, hsome⟩
                by_cases heq : a.outN = n ∧ a.actK = k
                · rcases heq with ⟨rfl, rfl⟩
                  have hset : (arr.set (a.outN * K + a.actK) (some a.prov))[a.outN * K + a.actK]'(by
                      rw [hsz']; exact idx_lt N K a.outN a.actK hn hk) = some a.prov := by
                    simp [Array.getElem_set_self]
                  have hr0 : countAt rest a.outN a.actK = 0 := hsome (by simp [hset])
                  have hca : countAt (a :: rest) a.outN a.actK = countAt rest a.outN a.actK + 1 := by
                    simp [countAt]
                  exact ⟨fun _ => by omega, fun hne => absurd hcell hne⟩
                · have hidx_ne : a.outN * K + a.actK ≠ n * K + k := by
                    intro hsame
                    have hKpos : 0 < K := by omega
                    have hd1 : (a.outN * K + a.actK) / K = a.outN := by
                      rw [Nat.mul_comm, Nat.mul_add_div hKpos, Nat.div_eq_of_lt hbnd.2, Nat.add_zero]
                    have hd2 : (n * K + k) / K = n := by
                      rw [Nat.mul_comm, Nat.mul_add_div hKpos, Nat.div_eq_of_lt hk, Nat.add_zero]
                    have hn_eq : a.outN = n := by rw [← hd1, hsame, hd2]
                    rw [hn_eq] at hsame
                    apply heq; exact ⟨hn_eq, by omega⟩
                  have hget : (arr.set (a.outN * K + a.actK) (some a.prov))[n * K + k]'(by
                      rw [hsz']; exact idx_lt N K n k hn hk) = arr[n * K + k]'(by
                      rw [hsz]; exact idx_lt N K n k hn hk) :=
                    Array.getElem_set_ne hidx (by rw [hsz]; exact idx_lt N K n k hn hk) hidx_ne
                  have hca : countAt (a :: rest) n k = countAt rest n k := by
                    have hbf : (a.outN == n && a.actK == k) = false := by
                      cases h1 : (a.outN == n) <;> cases h2 : (a.actK == k) <;> simp at h1 h2 ⊢
                      exact heq ⟨h1, h2⟩
                    simp [countAt, hbf]
                  rw [hget] at hnone hsome
                  rw [hca]; exact ⟨hnone, hsome⟩
          · cases hok
    · cases hok

def checkTileLayout (N K : Nat) (Q : QuantKind) (L : List Access) : Except Violation Unit :=
  if N = 0 ∨ K = 0 then
    match L with
    | [] => .ok ()
    | a :: _ => .error (.outOfBounds a.prov a.outN a.actK N K)
  else
    checkGo N K Q L (Array.replicate (N * K) none)

theorem checkTileLayout_sound {N K : Nat} {Q : QuantKind} {L : List Access}
    (hok : checkTileLayout N K Q L = .ok ()) : ValidTileLayout N K Q L := by
  unfold checkTileLayout at hok
  split at hok
  · next hz =>
    cases L with
    | nil =>
      refine ⟨by simp, ?_, by simp, by simp⟩
      intro n hn k hk; omega
    | cons a rest => cases hok
  · have hsz : (Array.replicate (N * K) (none : Option Prov)).size = N * K := by simp
    rcases checkGo_sound N K Q L _ hsz hok with ⟨hmem, hcnt⟩
    refine ⟨fun a ha => ⟨(hmem a ha).1, (hmem a ha).2.1⟩, ?_,
            fun a ha => (hmem a ha).2.2.1, fun a ha => (hmem a ha).2.2.2⟩
    intro n hn k hk
    exact (hcnt n hn k hk).1 (by simp)

private def checkOptTile (cond : Bool) (n k : Nat) (Q : QuantKind) (src : TileSource) :
    Except Violation (List Access) :=
  if cond then
    match resolveSource src with
    | .error e => .error e
    | .ok L =>
      match checkTileLayout n k Q L with
      | .error e => .error e
      | .ok () => .ok L
  else
    .ok []

private theorem checkOptTile_sound {cond : Bool} {n k : Nat} {Q : QuantKind} {src : TileSource}
    {L : List Access} (hok : checkOptTile cond n k Q src = .ok L) (hc : cond = true) :
    ValidTileLayout n k Q L := by
  unfold checkOptTile at hok
  simp [hc] at hok
  cases hr : resolveSource src with
  | error e => simp [hr] at hok
  | ok L0 =>
    simp [hr] at hok
    cases hchk : checkTileLayout n k Q L0 with
    | error e => simp [hchk] at hok
    | ok u =>
      simp [hchk] at hok
      subst hok
      exact checkTileLayout_sound hchk

def checkTileGridSpec (s : TileGridSpec) : Except Violation TileGrid :=
  if s.TN = 0 ∨ s.TK = 0 ∨ s.TN % s.quant.rowPeriod ≠ 0 ∨ s.TK % s.quant.kPeriod ≠ 0 then
    .error (.invalidTileDim s.TN s.TK s.quant.rowPeriod s.quant.kPeriod)
  else if s.maxPhysByte > s.physBufBytes then
    .error (.physOutOfBounds s.maxPhysByte s.physBufBytes)
  else if s.GN * s.TN < s.N then
    .error (.droppedTail (s.GN * s.TN) 0)
  else if s.GK * s.TK < s.K then
    .error (.droppedTail 0 (s.GK * s.TK))
  else
    match checkOptTile (decide (s.TN ≤ s.N ∧ s.TK ≤ s.K)) s.TN s.TK s.quant s.interior with
    | .error e => .error e
    | .ok intL =>
      match checkOptTile (decide (s.N % s.TN ≠ 0 ∧ s.TK ≤ s.K)) (s.N % s.TN) s.TK s.quant s.tailN with
      | .error e => .error e
      | .ok tNL =>
        match checkOptTile (decide (s.TN ≤ s.N ∧ s.K % s.TK ≠ 0)) s.TN (s.K % s.TK) s.quant s.tailK with
        | .error e => .error e
        | .ok tKL =>
          match checkOptTile (decide (s.N % s.TN ≠ 0 ∧ s.K % s.TK ≠ 0)) (s.N % s.TN) (s.K % s.TK) s.quant s.tailNK with
          | .error e => .error e
          | .ok tNKL =>
            .ok { N := s.N, K := s.K, TN := s.TN, TK := s.TK, GN := s.GN, GK := s.GK,
                  quant := s.quant, interior := intL, tailN := tNL, tailK := tKL, tailNK := tNKL }

/-- End-to-end checker soundness: `.ok g` proves `ValidTileLayout` on the full `(N, K)` matrix. -/
theorem checkTileGridSpec_sound {s : TileGridSpec} {g : TileGrid}
    (hok : checkTileGridSpec s = .ok g) :
    g.N = s.N ∧ g.K = s.K ∧ g.quant = s.quant ∧
    s.maxPhysByte ≤ s.physBufBytes ∧
    ValidTileLayout s.N s.K s.quant (expandGrid g) := by
  unfold checkTileGridSpec at hok
  split at hok; · cases hok
  next hdim =>
  split at hok; · cases hok
  next hphys =>
  split at hok; · cases hok
  next hGN =>
  split at hok; · cases hok
  next hGK =>
  cases h1 : checkOptTile (decide (s.TN ≤ s.N) && decide (s.TK ≤ s.K)) s.TN s.TK s.quant s.interior with
  | error e => simp [h1] at hok
  | ok intL =>
    simp [h1] at hok
    cases h2 : checkOptTile (!decide (s.N % s.TN = 0) && decide (s.TK ≤ s.K)) (s.N % s.TN) s.TK s.quant s.tailN with
    | error e => simp [h2] at hok
    | ok tNL =>
      simp [h2] at hok
      cases h3 : checkOptTile (decide (s.TN ≤ s.N) && !decide (s.K % s.TK = 0)) s.TN (s.K % s.TK) s.quant s.tailK with
      | error e => simp [h3] at hok
      | ok tKL =>
        simp [h3] at hok
        cases h4 : checkOptTile (!decide (s.N % s.TN = 0) && !decide (s.K % s.TK = 0)) (s.N % s.TN) (s.K % s.TK) s.quant s.tailNK with
        | error e => simp [h4] at hok
        | ok tNKL =>
          simp [h4] at hok
          subst hok
          refine ⟨rfl, rfl, rfl, by omega, ?_⟩
          exact tileGrid_sound
            { N := s.N, K := s.K, TN := s.TN, TK := s.TK, GN := s.GN, GK := s.GK,
              quant := s.quant, interior := intL, tailN := tNL, tailK := tKL, tailNK := tNKL }
            (by dsimp; omega) (by dsimp; omega)
            (Nat.dvd_of_mod_eq_zero (by dsimp; omega)) (Nat.dvd_of_mod_eq_zero (by dsimp; omega))
            (by dsimp; omega) (by dsimp; omega)
            (fun a b => checkOptTile_sound h1 (by dsimp at a b; simp [a, b]))
            (fun a b => checkOptTile_sound h2 (by dsimp at a b; simp [a, b]))
            (fun a b => checkOptTile_sound h3 (by dsimp at a b; simp [a, b]))
            (fun a b => checkOptTile_sound h4 (by dsimp at a b; simp [a, b]))

end TileLayout
