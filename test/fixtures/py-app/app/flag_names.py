from enum import Enum

NEW_CHECKOUT = "new_checkout"


class Flags(str, Enum):
    DARK_MODE = "dark_mode"
    SEARCH = "search_v2"
