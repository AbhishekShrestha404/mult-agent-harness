# Restaurant Menu Manager — end-to-end validation PRD

Build a runnable local full-stack application for one restaurant. The harness must plan and implement it autonomously as dependency-aware tasks. Keep the implementation small enough for a single-machine validation run. Use no external application service, hosted database, or secret.

## Required stack

- React and Vite frontend with an accessible, responsive interface.
- Express JSON API on Node.js 22.
- SQLite database stored in a local file. Prefer Node's built-in `node:sqlite` module so `npm install --ignore-scripts` works without native compilation. Initialize the schema automatically and keep records across process restarts.
- Root `package.json` with meaningful `test`, `build`, and `smoke` scripts. Document how to start the frontend and backend locally.

## Users and workflow

A restaurant manager can create, rename, list, and delete categories, then create and maintain items in those categories. The manager can search the menu by item name and filter by category and availability. Changes appear in the interface after a successful API response and remain after an application restart. Show loading, empty, success, and error states.

## Data and behavior

- Category: ID, unique nonblank name, optional description. Reject duplicate names. Define and test what happens if a category with items is deleted; do not leave orphaned items.
- Menu item: ID, category ID, name, optional description, price in integer minor currency units, availability flag, creation and update timestamps.
- Provide category CRUD and item CRUD through documented REST endpoints. Return appropriate HTTP status codes and JSON errors.
- Support item search by name and filters for category and availability. Search and filters should compose. Use parameterized SQL; never concatenate user input into SQL.
- Validate and trim strings, require valid category references, require a nonnegative integer price, and reject malformed IDs or unsupported payloads. The frontend should show useful field errors without bypassing server validation.

## Acceptance criteria

1. A new local database is initialized, categories and items can be created through the API, and data survives stopping and restarting the backend.
2. Category and item edit/delete flows work in both API and UI; category deletion follows the documented referential rule.
3. Search and combined filters return the expected items and leave stored data unchanged.
4. Invalid input receives a 4xx response with a useful error and does not alter persisted data.
5. Automated tests cover category/item CRUD, validation, filtering, persistence, and a real UI-to-API integration path where feasible.
6. `npm run build` produces the frontend bundle. `npm run smoke` starts or exercises the actual backend, performs a category/item data flow, and exits with a failing status if the flow breaks.
7. The generated README provides setup, start, test, build, smoke, API, and database-location instructions.

Plan this as **four or five** independently reviewable tasks with explicit dependencies. Combine closely related backend or frontend work so the free-model validation fits a limited request budget. Keep tests runnable once test files are introduced. Do not claim success from placeholder tests or mocked persistence.
