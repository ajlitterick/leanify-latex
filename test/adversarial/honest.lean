import Mathlib

-- Control: a genuine certificate that must be accepted.
theorem leanify_main (n : ℕ) : Even (n * (n + 1)) := Nat.even_mul_succ_self n
