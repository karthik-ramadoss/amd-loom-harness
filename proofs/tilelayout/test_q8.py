#!/usr/bin/env python3
"""Deterministic Q8_0 public-library test suite for proofs/tilelayout (no network)."""
from __future__ import annotations
import pathlib, subprocess, sys, tempfile

ROOT = pathlib.Path(__file__).resolve().parent
FIXTURE = ROOT / "fixtures/hrxlib_8966651c36f2/q8_0_bf16_matrix.loom"
CHECKER = ROOT / ".lake/build/bin/check_tilelayout"
EXTRACT = ROOT / "extract.py"

def run_case(loom_path: pathlib.Path, fn: str, extra: list[str], tmp: pathlib.Path):
    out_txt = tmp / "layout.txt"
    r_ext = subprocess.run([sys.executable, str(EXTRACT), str(loom_path), fn, "-o", str(out_txt), *extra],
                           capture_output=True, text=True)
    if r_ext.returncode != 0:
        return r_ext.returncode, None, r_ext.stdout + r_ext.stderr
    r_chk = subprocess.run([str(CHECKER), str(out_txt)], capture_output=True, text=True)
    return 0, r_chk.returncode, r_chk.stdout + r_chk.stderr

def mutate_in_fn(src: str, fn: str, old: str, new: str) -> str:
    anchor = f"@{fn}("
    pos = src.find(anchor)
    assert pos >= 0, f"function {fn} not found"
    idx = src.find(old, pos)
    assert idx >= 0, f"pattern not found inside @{fn}: {old!r}"
    return src[:idx] + new + src[idx + len(old):]

def check_boundary(out: str, label: str):
    assert "proved:" in out and "not_proved:" in out, f"{label}: missing trust boundary lines:\n{out}"

def main():
    assert FIXTURE.is_file(), f"missing fixture {FIXTURE}"
    assert CHECKER.is_file(), f"missing checker binary {CHECKER} (run lake build)"
    src = FIXTURE.read_text()
    passed = 0
    with tempfile.TemporaryDirectory() as td:
        tmp = pathlib.Path(td)

        # 1. Unchanged public library layouts -> verdict=ok
        ok_cases = [
            ("bf16 interleaved tok0", "ggml_q8_0_bf16_contract",
             ["--N", "80", "--K", "96", "--TN", "64", "--TK", "32", "--split-scales", "0", "--pipeline-depth", "1", "--token", "0"]),
            ("bf16 interleaved tok1", "ggml_q8_0_bf16_contract",
             ["--N", "80", "--K", "96", "--TN", "64", "--TK", "32", "--split-scales", "0", "--pipeline-depth", "1", "--token", "1"]),
            ("bf16 split_scales pipe2", "ggml_q8_0_bf16_contract",
             ["--N", "80", "--K", "96", "--TN", "64", "--TK", "32", "--split-scales", "1", "--pipeline-depth", "2", "--token", "1"]),
            ("f16 interleaved", "ggml_q8_0_f16_contract",
             ["--N", "80", "--K", "96", "--TN", "64", "--TK", "32", "--split-scales", "0", "--token", "0"]),
            ("f16 split_scales", "ggml_q8_0_f16_contract",
             ["--N", "80", "--K", "96", "--TN", "64", "--TK", "32", "--split-scales", "1", "--token", "1"]),
            ("f16_k64 interleaved N+K tail", "ggml_q8_0_f16_contract_k64",
             ["--N", "80", "--K", "96", "--TN", "64", "--TK", "64", "--split-scales", "0", "--token", "0"]),
            ("f16_k64 split_scales N+K tail", "ggml_q8_0_f16_contract_k64",
             ["--N", "80", "--K", "96", "--TN", "64", "--TK", "64", "--split-scales", "1", "--pipeline-depth", "2", "--token", "1"]),
            ("f16_k64 large 248320x2048", "ggml_q8_0_f16_contract_k64",
             ["--N", "248320", "--K", "2048", "--TN", "64", "--TK", "64", "--split-scales", "0", "--token", "0"]),
        ]
        for label, fn, extra in ok_cases:
            erc, crc, out = run_case(FIXTURE, fn, extra, tmp)
            assert erc == 0 and crc == 0, f"FAIL {label}: erc={erc} crc={crc}\n{out}"
            assert "verdict=ok" in out, f"FAIL {label}:\n{out}"
            check_boundary(out, label)
            print(f"PASS [ok] {label}: {out.splitlines()[0]}")
            passed += 1

        # 2. Single-line mutants -> exact named violation
        mutants = [
            ("mutant: swapped lane (producer loads wrong k-offset per lane)",
             "ggml_q8_0_bf16_contract",
             ["--N", "80", "--K", "96", "--TN", "64", "--TK", "32", "--split-scales", "0", "--token", "0"],
             "%codes = vector.load %codes_view[%local_k] : view<32xi8> -> vector<4xi8>",
             "%codes = vector.load %codes_view[%within_row_group] : view<32xi8> -> vector<4xi8>",
             "violation=swappedLane"),
            ("mutant: LDS write conflict (producer packet alias)",
             "ggml_q8_0_bf16_contract",
             ["--N", "80", "--K", "96", "--TN", "64", "--TK", "32", "--split-scales", "0", "--token", "0"],
             "%packet = index.rem %packet_group, %c8 : index",
             "%packet = index.rem %task, %c8 : index",
             "violation=ldsConflict"),
            ("mutant: swapped lane (consumer rhs0 reads second_k instead of first_k)",
             "ggml_q8_0_f16_contract_k64",
             ["--N", "80", "--K", "96", "--TN", "64", "--TK", "64", "--split-scales", "0", "--token", "0"],
             "%rhs0 = vector.fragment.load<rhs> %weight_fragment[%first_k, %fragment_column]",
             "%rhs0 = vector.fragment.load<rhs> %weight_fragment[%second_k, %fragment_column]",
             "violation=swappedLane"),
            ("mutant: wrong scale (lane/16 instead of lane%16)",
             "ggml_q8_0_bf16_contract",
             ["--N", "80", "--K", "96", "--TN", "64", "--TK", "32", "--split-scales", "0", "--token", "0"],
             "%scale_column = index.rem %lane, %c16 : index",
             "%scale_column = index.div %lane, %c16 : index",
             "violation=wrongScale"),
            ("mutant: wrong scale (split_scales drops within_group)",
             "ggml_q8_0_f16_contract_k64",
             ["--N", "80", "--K", "96", "--TN", "64", "--TK", "64", "--split-scales", "1", "--token", "0"],
             "%scale_delta = index.scale %block_row, %scale_bytes : index, offset -> offset",
             "%scale_delta = index.scale %block, %scale_bytes : index, offset -> offset",
             "violation=wrongScale"),
            ("mutant: dropped K-tail (stage_count = blocks/2 on odd K=96)",
             "ggml_q8_0_f16_contract_k64",
             ["--N", "80", "--K", "96", "--TN", "64", "--TK", "64", "--split-scales", "0", "--token", "0"],
             "%stage_count = index.div %padded_blocks, %c2 : index",
             "%stage_count = index.div %blocks, %c2 : index",
             "violation=droppedTail missing=(outN=0, actK=64)"),
            ("mutant: dropped K-tail (valid_block drops live 3rd K32 block)",
             "ggml_q8_0_f16_contract_k64",
             ["--N", "80", "--K", "96", "--TN", "64", "--TK", "64", "--split-scales", "0", "--token", "0"],
             "%valid_block = index.cmp ult, %candidate_block, %blocks : index",
             "%valid_block = index.cmp ult, %candidate_block, %c2 : index",
             "violation=droppedTail missing=(outN=0, actK=0)"),
            ("mutant: dropped N-tail (GN=floor(N/TN) drops rows 64..79)",
             "ggml_q8_0_bf16_contract",
             ["--N", "80", "--K", "96", "--TN", "64", "--TK", "32", "--GN", "1", "--split-scales", "0", "--token", "0"],
             None, None,
             "violation=droppedTail missing=(outN=64, actK=0)"),
        ]
        for idx, (label, fn, extra, old, new, expect) in enumerate(mutants):
            mpath = FIXTURE
            if old is not None:
                mpath = tmp / f"mut_{idx}.loom"
                mpath.write_text(mutate_in_fn(src, fn, old, new))
            erc, crc, out = run_case(mpath, fn, extra, tmp)
            assert erc == 0 and crc == 1, f"FAIL {label}: expected checker exit 1, got erc={erc} crc={crc}\n{out}"
            assert "verdict=fail" in out and expect in out, f"FAIL {label}: expected {expect!r}\n{out}"
            check_boundary(out, label)
            print(f"PASS [fail] {label}: {out.splitlines()[0]}")
            passed += 1

        # 3. Condition 4: unknown op must be a hard error, never skipped
        mpath = tmp / "mut_unknown_op.loom"
        mpath.write_text(mutate_in_fn(src, "ggml_q8_0_bf16_contract",
                                      "%c64 = index.constant 64 : index",
                                      "%c64 = index.constant 64 : index\n  %bad = vector.unknown_op %c0 : index"))
        erc, crc, out = run_case(mpath, "ggml_q8_0_bf16_contract",
                                 ["--N", "80", "--K", "96", "--TN", "64", "--TK", "32"], tmp)
        assert erc != 0 and "UnsupportedOpError" in out and "vector.unknown_op" in out, \
            f"FAIL unknown op check: erc={erc}\n{out}"
        print(f"PASS [strict] unknown op rejected: {out.splitlines()[-1]}")
        passed += 1

    print(f"ALL {passed} Q8_0 TileLayout tests passed.")

if __name__ == "__main__":
    main()
