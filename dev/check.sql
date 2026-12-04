-- Compare these results to the default fixture values in README.md.
SELECT 'accounts' AS table_name, COUNT(*) AS row_count FROM accounts
UNION ALL
SELECT 'users' AS table_name, COUNT(*) AS row_count FROM users
UNION ALL
SELECT 'addresses' AS table_name, COUNT(*) AS row_count FROM addresses
UNION ALL
SELECT 'categories' AS table_name, COUNT(*) AS row_count FROM categories
UNION ALL
SELECT 'suppliers' AS table_name, COUNT(*) AS row_count FROM suppliers
UNION ALL
SELECT 'products' AS table_name, COUNT(*) AS row_count FROM products
UNION ALL
SELECT 'product_categories' AS table_name, COUNT(*) AS row_count FROM product_categories
UNION ALL
SELECT 'warehouse' AS table_name, COUNT(*) AS row_count FROM warehouse
UNION ALL
SELECT 'stock' AS table_name, COUNT(*) AS row_count FROM stock
UNION ALL
SELECT 'orders' AS table_name, COUNT(*) AS row_count FROM orders
UNION ALL
SELECT 'order_items' AS table_name, COUNT(*) AS row_count FROM order_items
UNION ALL
SELECT 'order_status_history' AS table_name, COUNT(*) AS row_count FROM order_status_history
UNION ALL
SELECT 'payments' AS table_name, COUNT(*) AS row_count FROM payments
UNION ALL
SELECT 'shipments' AS table_name, COUNT(*) AS row_count FROM shipments
UNION ALL
SELECT 'reviews' AS table_name, COUNT(*) AS row_count FROM reviews
UNION ALL
SELECT 'support_tickets' AS table_name, COUNT(*) AS row_count FROM support_tickets;

SELECT id, public_id FROM accounts WHERE email = 'juan.perez@example.com';
SELECT id FROM support_tickets WHERE contact_email = 'juan.perez@example.com' ORDER BY id;
SELECT COUNT(*) AS power_user_orders FROM orders WHERE user_id = 2;
SELECT order_number, public_id, total_amount, currency FROM orders WHERE id = 102099;
