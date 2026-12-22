# Как устроен Garage_stock

Менеджер ведёт визиты в Google Sheets. В PWA входят владелец и механики.
Книга учёта владельца хранится отдельно от листа ALFORT.

## Запуск и проверка

Нужны Node 24 и Python 3.12+. После `npm ci` запустите `npm run check:garage`.
Для проверки экранов без аккаунта используйте `npm run check:garage -- browser`.
Тест соберёт приложение с вымышленными настройками и откроет его в Chromium.
Для ручного запуска [настройте Vite](../README.md#run-locally) и выполните `npm run dev`.
Зависимости и команды для SQL и книг собраны в [garage-checks.md](garage-checks.md).

## От адреса до экрана

1. [index.html](../index.html) загружает [App](../src/app.tsx#L230).
   [createAuthController](../src/auth.js#L13) проверяет сеанс, пользователя и активный профиль.
   При смене аккаунта [authChanged](../src/auth.js#L105) сразу отменяет результат прежней проверки.
   [account.html](../account.html) — отдельный вход для учётной записи.
2. [useWorkspaceRoute](../src/workspace-route.ts) следит за адресом, [resolveRoute](../src/navigation.js#L46) разбирает часть после `#`.
   [Workspace](../src/app.tsx#L133) выбирает компонент. Права на данные проверяет сервер.
3. Владелец начинает с [«Сегодня»](../src/workshop-today.tsx) (`#today`). [OwnerWorkspace](../src/owner-workspace.tsx)
   собирает разделы, [OwnerData](../src/owner-data.tsx) загружает общие списки.
   `#shift` ведёт к очереди «К закрытию», `#home` открывает расписание, `#orders` — журнал.
   [Меню](../src/workspace-navigation.tsx#L116) «Финансы» и «Настройки» открываются поверх раздела.
   [Стрелка](../src/owner-menu-route.ts) возвращает на уровень выше, крестик закрывает меню.
   `#orders/new` открывает [OrderEditor](../src/owner-editor.tsx), `#orders/custom-new` —
   [CustomOrderEditor](../src/owner-custom-orders.tsx). Сохранённый заказ открывает `OwnerOrderDialog`.
4. Механик начинает с `#my-work`. [MechanicBoard](../src/mechanic-board.tsx)
   показывает очередь и `#history`. В [mechanic-board-data.ts](../src/mechanic-board-data.ts)
   `useBoardOrders` читает `garage_list_orders`, `useBoardChanges` отправляет отметки и передачу.
   [Черновик комментария](../src/handoff-draft.ts) сохраняется в текущей вкладке. После восстановления
   механик заново проверяет состав работ и подтверждает передачу явно.
   Старые `#assigned`, `#manager-orders` и `#shift` механика ведут на эту же доску.
5. [Календарь механика](../src/mechanic-calendar.tsx) открывается по `#calendar`.
   [Недельное расписание](../supabase/migrations/20261222034541_mechanic_week_preferences.sql)
   содержит все визиты недели и собственный вид профиля. У нового профиля дни показаны строками.
   В «Столбцах» и «Строках» сразу видны все машины каждого дня. При плотной загрузке
   страницу можно прокручивать вниз. Заказы на выходные появляются сразу под буднями.
   По ссылке `#calendar/<понедельник>/<визит>` сервер повторно проверяет доступ к конкретному
   заказу. Кнопка «Календарь» и системный возврат восстанавливают место в расписании.
   После установки приложения перезагрузка раздела без сети сохраняет адрес. При возвращении
   связи Garage проверяет сеанс и профиль до загрузки заказов.
   Для визитов без права работы доступны только сведения календаря.
   Обычный синий фон означает работу в мастерской, тёплый фон со значком механика — личную отметку.

## Где изменить подпись механика?

[handoffLabel](../src/mechanic-vehicle.tsx#L162) задаёт подписи «Передать владельцу» и «Передать с остатком»
сразу на [доске](../src/mechanic-board.tsx#L478) и в [форме подтверждения](../src/mechanic-vehicle.tsx#L215).
Название вкладки задаёт [MECHANIC](../src/navigation.js#L12), заголовок — [title](../src/mechanic-board.tsx#L103).
Подпись самой работы собирает [taskName](../src/shift-model.ts#L100).
В `npm run check:garage -- browser` тест [check_immediate_handoff](../tests/browser-shift.py#L523) нажимает обе кнопки.

## Как указать цены в кастомном заказе?

Владелец открывает «Заказы» → «Новый заказ» и выбирает тип «Кастомный».
В блоке «Работы и цены» нажмите «Добавить работу» и укажите название и цену в BYN.
Сумма рассчитывается по работам автоматически. Пока хотя бы одна цена не указана,
итог остаётся неизвестным. Для бесплатной работы введите 0. Подготовка и загрев
появляются при оклейке и не увеличивают цену для клиента.

Если согласовали другую сумму, откройте «Цены» и включите «Указать общую сумму вручную».
Цены отдельных работ сохранятся. Снимите флажок, чтобы вернуть автоматический расчёт.
Начисления механикам и поступление денег от клиента регистрируются отдельно.

## Где округляют начисление?

[garage_payroll.calculate, блок rounded](../supabase/migrations/20261207181430_mechanic_payroll_formula.sql#L61)
округляет до рубля сумму автоматических начислений за работы и этапы **по каждому человеку**.
Ручные доли добавляются с точностью до копейки. [formatRoundingAdjustment](../src/pay-model.ts#L50)
показывает уже рассчитанную поправку со знаком. [Two half-ruble earnings](../tests/mechanic-payroll-formula.sql#L159)
проверяет 11 + 11 BYN и сохранённый результат. Сначала запустите `npm run check:garage -- finance`,
затем `npm run check:garage -- db`. Этот пример запускает только `db`.

Если вопрос о предупреждении в редакторе, начните с [previewExcessKopeks](../src/order-payroll-model.ts#L44).
Сумму фонда показывает [payrollFund](../src/order-payroll-model.ts#L29).
Оба расчёта проверяет `node --test tests/order-payroll-model.test.mjs`.

## Как ALFORT узнаёт прежний заказ?

[parseExistingSheetRows](../supabase/functions/pull-manager-sheets/parser.ts#L390) строит ключ из даты и VIN
в пределах источника. [runFeed](../supabase/functions/pull-manager-sheets/engine.ts#L218) выделяет пропавшие визиты.
Если ключ новый, [couldReplaceMissingVisit](../supabase/functions/pull-manager-sheets/engine.ts#L78)
помогает решить, нужна ли проверка владельцем. Эта функция сама не связывает заказы.
[garage_sheet_order_keys](../supabase/migrations/20261116203155_manager_comment_channel.sql#L22)
собирает известные ключи. Для связи в зеркале [alfort_mirror_bindings](../supabase/migrations/20261206110004_alfort_mirror_cutover.sql#L77)
требует ровно один заказ на визит и один визит на заказ.
В [списке спорных строк](../src/sheet-review.ts#L59) номер строки нужен только для перехода в таблицу.
Кнопка открытия заказа появляется при однозначном совпадении визита.

`npm run check:garage -- alfort` проверяет [загрузчик](../tests/existing-sheet-alfort.test.mjs#L129)
и [два визита одного VIN в БД](../tests/alfort-mirror-cutover.sql#L176) без Docker.
Для полного прогона синхронизации нужен также `npm run check:garage -- db`.

## От записи выплаты до остатка

1. Владелец открывает «Финансы» → «Движение денег» (`#cash-flow`).
   [payoutRecipients](../src/owner-cash-flow-model.ts#L47) готовит список активных аккаунтов.
   [MovementForm.save](../src/owner-cash-flow.tsx#L127) проверяет [заказ и получателя](../src/owner-cash-flow.tsx#L73).
   [createCashSubmission](../src/finance-submission.ts#L89) отправляет `garage_add_cash_movement`.
   Повтор после закрытия меню в том же сеансе сохраняет `p_request_id`.
2. [garage_cash.add_movement](../supabase/migrations/20261207161823_dated_cash_movements.sql#L127)
   проверяет владельца, получателя и дату, записывает копейки в `garage_cash.movements`.
   [read_month](../supabase/migrations/20261207161823_dated_cash_movements.sql#L94) отбирает выплаты по дате выдачи,
   [cashFlowForMonth](../src/owner-cash-flow-model.ts#L23) считает итог владельца.
3. Механик открывает [вкладку «Мои выплаты»](../src/workspace-navigation.tsx) (`#my-pay`).
   [MyEarnings](../src/my-earnings.tsx#L20) запрашивает `garage_my_statement` без ID получателя.
   [garage_pay.my_statement](../supabase/migrations/20261207161823_dated_cash_movements.sql#L301)
   выбирает данные текущего механика по `auth.uid()`.
4. [statementByVisit](../src/my-earnings-model.ts#L17) объединяет записи по виду заказа и ID.
   Начислено 12 346 коп., выдано 5 000 коп. — остаток **73,46 BYN**. Без известного начисления
   или без подтверждённой выдачи остаток не показан.

Проверки этого пути — [оба экрана](../tests/mechanic_payout_browser.py), [разделение получателей](../tests/personal-statement.sql)
и `node --test tests/my-earnings-model.test.mjs tests/owner-cash-flow-model.test.mjs`.
Для остальных задач см. [карту операций, таблиц и тестов](garage-project-review.md).
