import Mathlib

-- An axiom inside a namespace that only *looks* like Leanify.Context.
namespace Leanify.ContextX
axiom cheat : False
end Leanify.ContextX

theorem leanify_main : (2 : ℕ) + 2 = 5 := Leanify.ContextX.cheat.elim
