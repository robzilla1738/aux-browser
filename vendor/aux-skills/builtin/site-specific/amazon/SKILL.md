---
name: amazon
siteSpecific: true
description: "Work with Amazon search results, purchases, shipping details and the shopping cart."
icon: "/builtin-skills/v1/amazon.svg"
autoInject:
  keywords: ["Amazon"]
  url:
    - amazon.com
    - www.amazon.com
---

# Amazon shopping and orders

Use `/s?k=<encoded query>` to start a search. Scope the results to `[data-component-type="s-search-results"]` if it exists. Get order, return or invoice details from Your Orders. Select the correct account and delivery address before making choices about inventory, delivery or costs.

Open the cart to check quantities and totals. `#activeCartViewForm` can narrow the item list, while the checkout control may be outside the form. Verify prices, shipping, seller, variation and state on the current page. Treat checkout, order edits, payment and returns as distinct actions. After opening an order card or updating a quantity, read the current result before proceeding.

Common destinations on `www.amazon.com` are `/gp/css/order-history`, `/gp/cart/view.html` and `/gp/css/homepage.html`.
