# Ember & Oak demo shop: functional specification

Ember & Oak is a small coffee shop web application that runs locally at http://127.0.0.1:4817. A signed-in customer adds products to a cart, may apply a coupon, and pays with a pretend card. Nothing is charged or stored. This document covers the web pages; the JSON API is described in openapi.yaml.

To sign in: open /login, type any email address (for example dana@example.com) in "Email", type demo123 in "Password" and click "Log in". Every sign-in starts with an empty cart. All pages except /login need a signed-in customer, so a test of those pages signs in first. A test that needs products in the cart adds them itself.

Product prices: Coffee $18, Tea $12, Espresso $16, Cold Brew $14, Matcha Latte $15, Butter Croissant $9. A product is added with the link "Add <product name>" on /products, which opens the cart. The header link to the cart reads "Cart" followed by the number of units, for example "Cart 1", and "Cart 0" when the cart is empty.

To pay: with products in the cart, click "Proceed to payment" on the cart page. The payment page has the fields "Name on card", "Card number", "Expiry", "CVV" and the button "Pay now".

Delivery costs $5 and is free when the items are worth more than $40. Whole amounts are shown without decimals ($23), other amounts with two decimals ($21.20).

## REQ-1 Sign in

The sign-in page (/login) has the heading "Sign in", the fields "Email" and "Password" and the button "Log in".

- Any email address with the password "demo123" opens the products page (/products).
- Any other password, including "demo123" with different upper or lower case letters, keeps the customer on the sign-in page and shows "Wrong email or password".
- Spaces before or after the email address are ignored.
- Both fields are required, and "Email" must be a valid email address. Otherwise the browser does not submit the form and shows its own message, whose wording depends on the browser.

## REQ-2 Protected pages and sign out

- Opening /products, /cart, /payment or /thank-you without signing in opens the sign-in page with the message "Please sign in to continue".
- The button "Sign out" in the page header returns to the sign-in page, with no message. After signing out, the pages above need a new sign-in.
- Signing out empties the cart and removes the coupon.

## REQ-3 Products page

The products page (/products) has the heading "Products" and shows six products, each with a name, a description, a price, a label shown on its picture and a link "Add <product name>":

| Product          | Price | Label       | Description                                                |
| ---------------- | ----- | ----------- | ---------------------------------------------------------- |
| Coffee           | $18   | Bestseller  | House blend with notes of cocoa, hazelnut and brown sugar. |
| Tea              | $12   | Classic     | A bright, malty black leaf from a single highland garden.  |
| Espresso         | $16   | Intense     | Dense and syrupy, with a long dark chocolate finish.       |
| Cold Brew        | $14   | Summer      | Slow-dripped for 18 hours. Smooth, sweet and never bitter. |
| Matcha Latte     | $15   | New         | Ceremonial grade matcha whisked into velvet milk.          |
| Butter Croissant | $9    | Baked daily | 27 flaky layers, out of the oven every morning.            |

The page header has the link "Shop" (to the products page) and the link "Cart" with the number of units in the cart, which opens the cart page (/cart).

## REQ-4 Adding a product to the cart

- Clicking "Add <product name>" adds one unit, opens the cart and shows "<product name> was added to your cart", for example "Coffee was added to your cart".
- Adding the same product again raises its quantity by one, up to 10, and shows the same message.
- Adding a product that already has 10 units opens the cart with the same message, and the quantity stays 10.
- Reloading the cart page does not add the product again.
- The number next to "Cart" in the header is the total number of units.
- The link "Continue shopping" returns to the products page and the cart keeps its content.

## REQ-5 Changing the cart

The cart page (/cart) has the heading "Your cart". Every product line shows the name, the price of one unit (for example "$18 each"), the quantity and the price of the line. The quantity is a number between the buttons "Decrease <product name>" and "Increase <product name>". The price of the line is the price of one unit times the quantity, for example $36 for two Coffees.

- "Increase <product name>" adds one unit. The button is disabled at 10 units.
- "Decrease <product name>" removes one unit. The button is disabled at 1 unit.
- "Remove <product name>" removes the whole line.
- An empty cart shows "Your cart is empty", with no coupon field, no "Items", "Delivery" or "Total" lines and no "Proceed to payment" link.

## REQ-6 Amounts and delivery fee

Below the product lines the cart shows "Items $<sum>", "Delivery $5" or "Delivery free", and "Total $<amount>".

- Delivery is $5 when the items are worth $40 or less, and free when they are worth more than $40.
- One Coffee: "Items $18", "Delivery $5", "Total $23".
- Two Coffees: "Items $36", "Delivery $5", "Total $41".
- Three Coffees: "Items $54", "Delivery free", "Total $54".
- Exactly $40 (one Espresso, one Matcha Latte and one Butter Croissant): "Delivery $5", "Total $45".
- The delivery fee depends on the value of the items before any discount.
- With a coupon, "Items" still shows the sum before the discount. For one Coffee with the coupon: "Items $18", "Discount -$1.80", "Delivery $5", "Total $21.20".

## REQ-7 Coupon

A cart with products has the field "Coupon code" and the button "Apply".

- The code "WELCOME10" takes 10% off the items. Upper and lower case letters and surrounding spaces do not matter.
- With the coupon the cart shows "Coupon WELCOME10 applied", a "Clear coupon" button and a "Discount -$<amount>" line, and the field "Coupon code" and the button "Apply" are hidden, so only one coupon can be applied. For one Coffee: "Discount -$1.80" and "Total $21.20".
- Any other code, an empty field or a field with spaces only shows "This coupon is not valid", the total does not change and the field is empty again.
- "Clear coupon" removes the discount and shows the coupon field again, empty.
- An applied coupon stays after reloading the page and on the payment page, until it is cleared, the customer signs out or the order is paid.

## REQ-8 Payment page

The link "Proceed to payment" opens the payment page (/payment) with the heading "Payment".

- It lists every product as "<quantity> × <product name>" with its line price, then the discount (when a coupon is applied) as "Discount -$<amount>", the delivery fee as "Delivery $5" or "Delivery free", and "Amount to pay $<amount>", which equals the total in the cart.
- For one Tea: "1 × Tea", "$12", "Delivery $5", "Amount to pay $17". For one Coffee with the coupon: "Discount -$1.80", "Amount to pay $21.20".
- It has the fields "Name on card", "Card number", "Expiry" and "CVV", the button "Pay now" and the link "Back to cart".
- Opening /payment with an empty cart opens the cart page.

## REQ-9 Payment validation

"Pay now" checks the fields in this order and shows the message of the first problem only:

1. "Name on card" is empty or has spaces only: "Enter the name on the card".
2. "Card number" is not 16 digits (spaces are ignored): "The card number must have 16 digits".
3. "Expiry" is not in the form MM/YY (two digits, a slash, two digits) with a month from 01 to 12: "Enter the expiry date as MM/YY". For example "1/30" and "13/30" are rejected.
4. The expiry month is in the past: "This card has expired". A card is valid until the end of its expiry month, so a card that expires in the current month is accepted.
5. "CVV" is not 3 digits: "The CVV must have 3 digits".

After an error the customer stays on the payment page, the name stays filled in and the other fields are empty.

## REQ-10 Order confirmation

Valid details are, for example, the name "Dana Levi", the card number "4242 4242 4242 4242", the expiry "12/30" and the CVV "123".

- "Pay now" with valid details opens the confirmation page (/thank-you), which shows "Thank you for your purchase!", "Your order is on its way. We hope you enjoy every sip." and "Order number: " followed by EO- and 6 digits. The number is chosen at random for each order.
- Reloading the confirmation page shows the same confirmation. Opening /payment afterwards opens the cart page, because the cart is empty.
- The cart is emptied and the coupon is removed.
- The link "Back to the menu" returns to the products page.
