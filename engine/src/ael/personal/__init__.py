"""Personal data: mail, calendars, contacts and notes in the person's own accounts (docs/decisions/0013).

An account is a table in the policy, never a secret:

    [accounts.home]
    kind = "imap"                       # imap, caldav, carddav, google, microsoft or local
    address = "ada@example.org"         # what mail is sent from
    imap_host = "imap.example.org"      # port 993 (TLS) unless imap_port says 143 (STARTTLS)
    smtp_host = "smtp.example.org"      # port 465 (TLS) unless smtp_port says 587 (STARTTLS)
    username = "ada@example.org"        # default: address
    # secret_env = "AEL_ACCOUNT_HOME"   # the app password's environment variable (the default)

    [accounts.calendar]
    kind = "caldav"
    url = "https://dav.example.org/calendars/ada/"
    username = "ada"

    [accounts.files]
    kind = "local"
    calendar = "~/Calendars"            # .ics files (a file or a folder of them)
    contacts = "~/Contacts"             # .vcf files
    notes = "~/Notes"                   # Markdown notes

    [accounts.work]
    kind = "google"                     # or "microsoft": the desktop app holds the sign-in
    address = "ada@work.example"
    services = ["mail", "calendar", "contacts"]

    [mail]
    daily_limit = 20                    # recipients per account and day, over every run
    postal_address = "Ada Ltd, 1 Main St, Springfield"   # needed for marketing: true

The grants name accounts: `"mail.read" = ["home"]`, `"mail.send" = ["home"]`, `"calendar.read" = ["*"]`.
Passwords reach the engine only as environment variables (the desktop app sets them from its keychain);
Google and Microsoft access tokens come from the app for each call (ael.personal.tokens).
"""
