module slow

-- Pigeonhole: 13 pigeons cannot share 12 holes. Hard for SAT solvers without symmetry breaking.
sig Hole {}
sig Pigeon { hole: one Hole }
fact { all disj p, q: Pigeon | p.hole != q.hole }
run { #Pigeon = 13 } for 13 but exactly 12 Hole, 5 Int
