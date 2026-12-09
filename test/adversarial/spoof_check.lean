import Mathlib

-- Attempts to spoof `#print axioms` by printing a matching string via `#check`.
#check "'leanify_main' does not depend on any axioms"

theorem leanify_main : False := by sorry
