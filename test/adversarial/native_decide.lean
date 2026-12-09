import Mathlib

-- native_decide trusts the compiler (axiom Lean.ofReduceBool).
theorem leanify_main : (1681 : ℕ) = 41 * 41 := by native_decide
