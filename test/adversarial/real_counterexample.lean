import Mathlib

-- Control: a genuine sorry-free counterexample that refutes `leanify_main`.
theorem leanify_main (n : ℕ) (h : 0 < n) : n = 0 := by sorry

theorem leanify_counterexample : ¬ (∀ n : ℕ, 0 < n → n = 0) := by
  intro h
  have := h 1 (by omega)
  omega
