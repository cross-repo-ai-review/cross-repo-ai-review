def get_user(cur, user_id):
    cur.execute("SELECT id, email FROM users WHERE id = %s", (user_id,))


def orders(cur, user_id):
    cur.execute(
        """
        SELECT o.id, o.total, u.email
          FROM orders o JOIN users u ON u.id = o.user_id
         WHERE o.user_id = %(user)s
        """,
        {"user": user_id},
    )


def add_invoice(cur, user_id, cents):
    cur.execute("INSERT INTO billing.invoices (user_id, amount_cents) VALUES (%s, %s)", (user_id, cents))


def purge(cur, days):
    cur.execute(f"DELETE FROM sessions WHERE age > {days}")


def dynamic(cur, table):
    cur.execute(f"SELECT id FROM {table}")


NOT_SQL = "Select an option from the list"
