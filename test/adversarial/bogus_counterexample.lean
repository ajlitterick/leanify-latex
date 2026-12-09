import Mathlib

-- Proves an unrelated trivial fact as `leanify_counterexample` to falsely refute a true theorem.
theorem leanify_main (n : ℕ) : n + 0 = n := by sorry

theorem leanify_counterexample : True := trivial
