"""The shop floor: which aisle each section is in (shown on product pages, the shopping list
and the store map). Change the numbers here to match the real shop."""
AISLES = {
    "Stationery": 1,
    "Snacks": 2,
    "Biscuits & Chocolates": 3,
    "Beverages": 4,
    "Instant Food": 5,
    "Personal Care": 6,
    "Household": 7,
    "Electronics & Hobby": 8,
}


def aisle_for(category):
    return AISLES.get(category)


# Default GST rates (% included in the price) under the GST rates in force from 22 September 2025.
# They are only a starting point: confirm each with the shop's accountant and change it in
# Admin > Products > Edit. Name rules are checked first, then the section.
GST_BY_NAME = [
    ("notebook", 0), ("pencil", 0), ("eraser", 0),
    ("coca-cola", 40), ("cola", 40), ("red bull", 40), ("energy drink", 40),
]
GST_BY_SECTION = {
    "Stationery": 18, "Snacks": 5, "Biscuits & Chocolates": 5, "Beverages": 5, "Instant Food": 5,
    "Personal Care": 5, "Household": 18, "Electronics & Hobby": 18,
}
GST_RAZOR = ("razor", 18)


def default_gst_rate(name, category):
    import re
    lowered = (name or "").lower()
    for word, rate in GST_BY_NAME + [GST_RAZOR]:
        if re.search(r"\b" + re.escape(word), lowered):      # whole words: "chocolate" is not "cola"
            return rate
    return GST_BY_SECTION.get(category, 18)
