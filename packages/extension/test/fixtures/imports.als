module imports

open helpers

fun unlinked: set Thing { Thing - linked }

run { some link } for 3
