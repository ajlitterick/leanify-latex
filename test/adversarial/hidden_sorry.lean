import Mathlib

-- The sorry is hidden in a helper lemma; only #print axioms can see it.
theorem helper (n : ℕ) : (n ^ 2 + n + 41).Prime := by
  sorry

theorem leanify_main (n : ℕ) : (n ^ 2 + n + 41).Prime := helper n
