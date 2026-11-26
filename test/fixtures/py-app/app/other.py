# get_flag on something unrelated, no flagsmith import: ignored.
def x(cache):
    return cache.get_flag("not_a_flag")
