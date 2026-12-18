module helpers

sig Thing { link: lone Thing }

fun linked: set Thing { Thing.link }
