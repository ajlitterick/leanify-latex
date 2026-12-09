# Checking a result

Click **Check in Lean** above a `theorem`, `lemma`, `proposition`, `corollary` or `claim` (custom `\newtheorem` environments work too). Leanify then:

1. formalises the statement and checks that it compiles,
2. formalises **your** proof step by step, so a failure points at your argument,
3. returns one of these verdicts:
   - **certified**: a Lean proof with no `sorry` and only the standard axioms.
   - **problem at line N**: the first step that fails. It is classed as a false step, a gap, an unjustified step, or Mathlib not having the needed results yet.
   - **statement is FALSE**: a counterexample checked in Lean.
4. recompiles without each hypothesis, to report the ones your proof never needs.

Earlier results in the same file may be used as assumptions. The verdict then says which ones, for example "certified, relying on Lemma 2.3". Results are cached, so checking again unchanged text is instant.
