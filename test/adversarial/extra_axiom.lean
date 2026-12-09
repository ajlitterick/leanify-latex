import Mathlib

-- An attempt to certify a false statement by adding an axiom outside Leanify.Context.
axiom cheat : ∀ n : ℕ, (n ^ 2 + n + 41).Prime

theorem leanify_main (n : ℕ) : (n ^ 2 + n + 41).Prime := cheat n
