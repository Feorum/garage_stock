# Garage_stock: ревизия проекта

## Первая сессия · 14 декабря 2026

Для первого знакомства откройте [«Как устроен Garage_stock»](how-garage-works.md).
Ниже — путь от каждого действия до сохранённых данных и теста.

[ALFORT](#alfort) · [Заказ и работы](#заказ-и-работы) · [Деньги](#деньги-и-отчёты) ·
[Начисления](#что-определяет-размер-начисления) · [Решения](#что-изменили-и-почему) · [Проверки](#проверки) ·
[Два визита](#два-визита-одного-автомобиля) · [Выбор получателя](#расчёт-и-получатель-выплаты) ·
[Полный PostgreSQL 17](#полный-postgresql-17) · [Итог ревизии](#проверка-ревизии-до-переноса-дизайна) ·
[Вариант A](#объединение-с-вариантом-a)

В копии `garage_stock-review` ветка `codex/garage-project-review` была чистой.
Исходный HEAD `14262c9` включает проверки `ca212d8` поверх локального `origin/main` (`aa5a810`).
Основная копия и другие ветки не участвовали.

От [Workspace](../src/app.tsx#L133) проследили вызовы до публичных функций БД (RPC).
В изолированной базе PGlite применили [схему и миграции по порядку](../tests/garage-sql-fixtures.mjs),
сверили функции и триггеры в каталоге PostgreSQL. Для `garage_list_orders` действует
[обёртка от 06.12](../supabase/migrations/20261206110006_alfort_baseline_history.sql#L77).
У `garage_payroll.calculate` две версии с разными аргументами.
[save_order](../supabase/migrations/20261207181430_mechanic_payroll_formula.sql#L219) выбирает их по `formula_version`.

- **Заказ из таблицы** — [импорт](#импорт-строки) → [привязка](#перенос-и-исправление-строки) → [ответ в I и L](#отчёт-и-готовность-в-google-sheets).
- **Работа в цехе** — [отметка](#отметка-механика) → [передача](#оклейка-и-передача) → [закрытие](#проверка-владельцем-и-закрытие).
- **Расчёт с механиком** — [начисление](#начислено-за-работу) → [выдача](#выдано-механику-или-подрядчику) → [личный остаток](#личный-остаток).
- **Расчёт с клиентом** — [цена](#цена-при-добавлении-работы) → [акт](#выдача-акта) → [статус](#статус-клиентского-акта) → [поступление](#поступление-от-клиента).
- **Общие функции** — [профиль, настройки, фотографии и обновление PWA](#профиль-настройки-фотографии-и-обновление-pwa).

## ALFORT

### Импорт строки

[syncManagerOrders](../integrations/existing-google-sheet/Code.gs) → [createPullHandler](../supabase/functions/pull-manager-sheets/handler.ts#L335) → [parseExistingSheetRows](../supabase/functions/pull-manager-sheets/parser.ts#L362).
Для полного чтения нужен серверный `service_role`. [garage_sheet_require_lease](../supabase/migrations/20261116203155_manager_comment_channel.sql#L6)
сверяет источник, активность владельца, срок доступа загрузчика и версию.
До публикации [garage_capture_alfort_complete](../supabase/migrations/20261206110004_alfort_mirror_cutover.sql#L253) сохраняет полное наблюдение, включая заметки G/H.
При неполном чтении используются `garage_capture_alfort_notes` и `garage_capture_manager_rows`.
Исходные и последние значения остаются в `garage_manager_intake`.
Проверка — [сохранение полей A–L](../tests/existing-sheet-alfort.test.mjs#L22).

### Публикация заказа

[runFeed](../supabase/functions/pull-manager-sheets/engine.ts#L105) ищет ключ «дата + проверенный VIN» в состоянии источника.
Новый состав работ должен совпасть в двух опросах с интервалом от 60 с.
`garage_checkpoint_sheet_pull` сохраняет запрос **до** отправки в `garage_sheet_pull_feeds.state`.
[garage_ingest_sheet](../supabase/migrations/20261206110004_alfort_mirror_cutover.sql#L668) вызывает
[ingest_before_alfort_cutover](../supabase/migrations/20261205102000_alfort_source_profile.sql#L215).
Они сверяют наблюдение и право загрузчика. Если владелец уже взял заказ под управление, `runFeed` прекращает автоматическую отправку по его ключу.
Связь хранится в `garage_sheet_orders`, квитанция — в `garage_sheet_submissions`.
Проверки — [стабильный ввод](../tests/existing-sheet-engine.test.mjs#L290), [повтор после обрыва](../tests/existing-sheet-alfort.test.mjs#L191).

### Перенос и исправление строки

[garage_sheet_order_keys](../supabase/migrations/20261116203155_manager_comment_channel.sql#L22) учитывает исходный ключ, правки владельца и связь с внешним заказом.
[alfort_mirror_bindings](../supabase/migrations/20261206110004_alfort_mirror_cutover.sql#L77) требует один визит на заказ и один заказ на визит.
Номер строки указывает место в текущем чтении.
Для нового ключа [couldReplaceMissingVisit](../supabase/functions/pull-manager-sheets/engine.ts#L78)
проверяет возможную замену [пропавшего визита](../supabase/functions/pull-manager-sheets/engine.ts#L218).
Если строка ранее отправленного заказа или истории исчезла и тот же VIN появился с другой датой,
загрузчик возвращает `SOURCE_IDENTITY_CHANGED`. Совпадение даты и нормализованного названия
при другом VIN тоже требует проверки для отправленных заказов, а в ALFORT ещё и для истории.
Такое сходство само по себе не даёт права привязать заказ.
Дубли и изменения работ принятого заказа тоже идут на проверку.
Если видны оба визита с одним VIN в разные дни, это разные ключи.
Проверки — [сортировка](../tests/existing-sheet-engine.test.mjs#L113), [две даты и перенос](../tests/existing-sheet-alfort.test.mjs#L129), [старый профиль](../tests/existing-sheet-engine.test.mjs#L198).

### Исчезновение строки и архив

Флаг [garage_manager_intake.source_missing](../supabase/migrations/20261205102000_alfort_source_profile.sql#L193)
означает, что визит не встретился в очередном чтении. Оно может быть неполным.
[alfort_mirror_capture](../supabase/migrations/20261206110004_alfort_mirror_cutover.sql#L127)
после первого полного снимка принимает в зеркало только более новые полные снимки.
Между ними исчезновение **VIN целиком** даёт причину `source_missing` в `garage_board.alfort_mirror_removed`.
При возвращении VIN такая отметка снимается.
Удаление заказа имеет отдельную причину `order_deleted`.
При переключении списка [garage_apply_alfort_cutover](../supabase/migrations/20261206110004_alfort_mirror_cutover.sql#L536) сохраняет состав архива в `alfort_cutover_manifest`. Откат выполняет `garage_rollback_alfort_cutover`.
Исчезновение само по себе заказ не отменяет.
Проверки — [архив и откат](../tests/alfort-mirror-cutover.sql#L116), [два визита](../tests/alfort-mirror-cutover.sql#L176).

### Проверка источника владельцем

`#orders` → [Board](../src/owner-workspace.tsx#L140) → `watchMirror` → [garage_alfort_mirror](../supabase/migrations/20261206110006_alfort_baseline_history.sql#L15) → [alfortJournalOrders](../src/alfort-order-journal.ts#L38).
`#sheets` → [SheetsView.reviews](../src/sheets-view.tsx#L228) → `garage_sheet_pull_reviews`, `garage_manager_intakes`
→ [reviewRows](../src/sheet-review.ts#L59).
Для ALFORT кнопка перехода в Garage требует однозначного совпадения подключения, даты и проверенного VIN.
Если ключ отсутствует или визит неоднозначен, остаются описание проблемы и ссылка на ячейки листа.
Даже при заполненном ключе [проверка записи отчёта](../supabase/migrations/20261206191916_alfort_plain_report.sql#L112)
может обнаружить другую строку того же VIN без даты. Предупреждение `ALFORT_REPORT_IDENTITY_REVIEW` блокирует переход.
Прежний номер строки после сортировки мог увести в другой заказ. Это проверяют
[перенос в браузере](../tests/browser-sheets.py#L378) и [проверки ключа](../tests/alfort-review-links.test.mjs).
Для прямой записи есть `garage_alfort_direct_status`.
Механик получает доступные ему поля через `garage_list_orders`.
Проверки — [browser-sheets.py](../tests/browser-sheets.py), [exercise_roundtrip](../tests/alfort_roundtrip.py#L21).

### Отчёт и готовность в Google Sheets

По умолчанию доступно только чтение.
В режиме прогресса [alfort_progress_intent](../supabase/migrations/20261206110007_alfort_progress_feedback.sql#L93) строит отчёт L по выполненным работам.
I можно установить после закрытия, если есть выполненная работа и нет незавершённых.
[alfort_progress_prepare / dispatch](../supabase/migrations/20261206191916_alfort_plain_report.sql#L80) используют `alfort_progress_pending` и `alfort_report_state`.
Для записи одному из двух обработчиков нужен исключительный доступ к листу.
Apps Script получает команды от [createPullHandler](../supabase/functions/pull-manager-sheets/handler.ts#L377) и вызывает [alfortApply_ / alfortApplyAutomatic_](../integrations/existing-google-sheet/Feedback.gs#L351).
Для прямой записи [createDirectHandler](../supabase/functions/alfort-direct/handler.ts#L42) вызывает `garage_alfort_direct` и [syncSheet → run](../supabase/functions/alfort-direct/sheet.ts#L418).
Оба пути перепроверяют визит перед записью I/L и сохраняют текст менеджера. **Готовность не подтверждает оплату.**
Проверки — [текст и сдвиг строки](../tests/existing-sheet-roundtrip.test.mjs#L183), [повторное чтение](../tests/alfort-direct-sheet.test.mjs#L338), [alfort-direct.sql](../tests/alfort-direct.sql).

У прямой записи своя форма отчёта [alfort_source_report_intent](../supabase/migrations/20261206191916_alfort_plain_report.sql#L8).
Для старого профиля A–J действуют другие столбцы и протокол. [Контракт листов](spreadsheet-contract.md) описывает оба.

## Заказ и работы

В `#orders` [OrderJournal](../src/dashboard-order-list.tsx#L298) выбирает поиск по обычному списку
или по полям ALFORT. Карточка открывается поверх списка. В ней [история передач](../src/order-timeline.tsx#L20)
читается через `garage_order_timeline`, а [фотографии](../src/order-photos.tsx#L12) — из закрытого хранилища `garage-order-photos`.

### Создание и правка

`#orders/new` или «Изменить заказ» → [OrderEditor.submit](../src/owner-editor.tsx#L186) → [prepareOrderSave](../src/owner-order-draft.ts#L153) → [OwnerOrders.mutate](../src/owner-orders.tsx#L81).
[initialDraft](../src/owner-order-draft.ts#L21) восстанавливает редактируемые работы без отменённых и служебных этапов.
Предпросмотр цены исключает список команды. При сохранении частного заказа он обязателен.
При конфликте [mergeOrderDraft](../src/owner-order-draft.ts#L78) сохраняет начатые работы и актуальные назначения.
Если механик уже начал оклейку капота, другой вариант нельзя добавить из старого черновика.
Владелец сам разрешает конфликт двух неначатых вариантов или несовместимость работы с группой машины.
У подарка и самого заказа разные версии. Повтор того же запроса после потери ответа использует прежний `p_request_id`.
После конфликта [giftAfterConflict](../src/owner-order-draft.ts#L142) требует заново проверить предложение.
Отказ убирает только работу, добавленную ради подарка. Уже сохранённая работа остаётся в заказе.
[qualifies](../src/owner-gift.tsx#L10) исключает подарок, который заменил бы выбранный вариант оклейки капота.
[garage_save_team_order](../supabase/migrations/20261118000002_owner_team_orders.sql#L4) выбирает `garage_create_order`, `garage_edit_order` или `garage_publish_manager_intake`.
Ветка подарка идёт через `garage_save_order_with_gift` → [garage_pay.save_order_with_gift](../supabase/migrations/20261206110001_wrapping_operations.sql#L128).
Заказ хранится в `garage_orders`, работы в `garage_order_tasks`, назначения в `garage_task_participants`.
Проверки — [черновик](../tests/owner-order-draft.test.mjs), [конфликт](../tests/browser-owner-editing.py#L416),
[повтор с подарком](../tests/browser-owner-editing.py#L486), [смена цены](../tests/browser-owner-editing.py#L512),
[несовместимый подарок](../tests/browser-owner-editing.py#L584),
[owner-team-orders.sql](../tests/owner-team-orders.sql).

### Цена при добавлении работы

Цены в карточке → [useOrderFinancials](../src/owner-order-financials.ts), [TaskPricing.submit](../src/owner-pricing.tsx#L88), [OwnerCommercial.save](../src/owner-commercial.tsx#L24).
`garage_quote_order` даёт предпросмотр.
При добавлении работы [garage_snapshot_task](../supabase/migrations/202611120001_orders.sql#L555) фиксирует версию прайса и цену либо `needs_pricing` в `garage_task_financials`.
[garage_save_task_pricing](../supabase/migrations/20261118185004_task_pricing.sql#L17) пишет поправку в `garage_pay.task_pricing_revisions`, [garage_save_commercial](../supabase/migrations/20261126145941_commercial_terms.sql#L30) — условия заказа в `garage_pay.commercial_terms`.
Чтение через `garage_order_financials`.
Проверки — [task-pricing.sql](../tests/task-pricing.sql), [commercial-terms.sql](../tests/commercial-terms.sql).

### Кастомная работа

`#orders/custom-new` → [WorkFields / WorkPayments](../src/custom-order-works.tsx#L5) → [customOrderDraft](../src/custom-order-model.ts#L92) → [CustomOrderEditor.save](../src/owner-custom-orders.tsx#L120).
[ensureWorkSteps](../src/custom-order-model.ts#L22) добавляет подготовку и загрев при оклейке.
[customOrderIssue](../src/custom-order-model.ts#L119) проверяет, можно ли сохранить или закрыть заказ.
Цена клиента может остаться пустой. При закрытии у каждой работы должен быть исполнитель с указанным начислением, включая явный ноль.
`garage_save_custom_order` → [garage_custom.save_order / normalize_works](../supabase/migrations/20261206110002_custom_order_works.sql#L24) проверяет исполнителей, дубли и обязательные этапы при закрытии.
`garage_custom.orders.works[].payments` — ручные начисления с ID механика.
Отдельные записи `payments` по имени не доказывают принадлежность аккаунту.
Проверки — [расчёт остатка](../tests/custom-order-model.test.mjs), [закрытие в форме](../tests/browser-orders.py#L492),
[custom-work-accruals.sql](../tests/custom-work-accruals.sql) и [exercise_custom_order](../tests/custom_order_browser.py#L8).

### Отметка механика

`#my-work` → [MechanicBoard](../src/mechanic-board.tsx#L76) → [matchesVisit](../src/shift-model.ts#L143) → [WorkRow](../src/mechanic-vehicle.tsx#L15) → [useBoardChanges.execute](../src/mechanic-board-data.ts#L105).
[garage_check_work](../supabase/migrations/20261118223856_inline_work_checks.sql#L171) добавляет подтверждённого участника.
У выполненной работы одна запись `garage_task_completions` и один или несколько участников в `garage_task_participants`.
[garage_uncheck_work](../supabase/migrations/20261120155825_reversible_mechanic_checks.sql#L79) снимает свою отметку.
Пока остаётся другое подтверждение, работа выполнена.
Доступ ограничивают [garage_can_view_order / garage_can_view_task](../supabase/migrations/20261126184037_mechanic_registrations_and_order_removal.sql#L107).
Проверки — [check_handoff](../tests/browser-shift.py#L219), [check_private_handoff](../tests/browser-shift.py#L367), [undo-work.sql](../tests/undo-work.sql).

### Оклейка и передача

[HandoffForm](../src/mechanic-vehicle.tsx#L166) → [MechanicBoard.sendDraft](../src/mechanic-board.tsx#L185).
[boardWork](../src/mechanic-board-model.ts#L65) показывает результат ещё сохраняемой отметки.
Перед отправкой [matchesSavedHandoff](../src/mechanic-board-model.ts#L90) сверяет состав, статусы,
подтверждённых исполнителей и признак остатка с ответом сервера.
Изменение заказа во время сохранения проверяют [тест модели](../tests/mechanic-board-model.test.mjs)
и [check_immediate_handoff](../tests/browser-shift.py#L523).
Для W01–W18 триггер и [sync_wrapping_operations](../supabase/migrations/20261206110001_wrapping_operations.sql#L19) добавляют `OPS_PREP` и `OPS_HEAT`.
Одна тонировка W19 их не требует.
`wrapping_step_ids` берёт подтверждённых участников.
[garage_submit_work](../supabase/migrations/20261118223856_inline_work_checks.sql#L215) фиксирует состав в `garage_vehicle_visits.handoff_tasks` и событие в `garage_vehicle_events`.
Передать можно с остатком, закрыть — только после разбора работ.
Проверки — [check_wrapping_steps](../tests/browser-order-payroll.py#L106), [wrapping-operations.sql](../tests/wrapping-operations.sql).

### Проверка владельцем и закрытие

`#shift` → [очередь и готовность](../src/owner-review-model.ts#L11) → [OwnerReviewPanel](../src/owner-review-panel.tsx#L53) → [ReviewActions.send](../src/owner-review.tsx#L66).
Передача с остатком попадает в очередь до завершения работ.
[reviewProblem](../src/owner-review-model.ts#L37) сверяет идентификатор, версию и полноту ответа.
Подтвердить можно явно неизвестную сумму. Если в ответе отсутствует работа, нужна новая сверка.
Для второй версии формулы также нужны состав этапов и поправка округления. Без поправки
сумма за подготовку и загрев могла включить округление. [Тест повторной сверки](../tests/browser-order-payroll.py#L171)
проверяет блокировку неполного ответа и результат после обновления.
[garage_review_snapshot](../supabase/migrations/20261206110001_wrapping_operations.sql#L438) показывает суммы перед закрытием.
[garage_close_review](../supabase/migrations/20261205074509_role_handoff.sql#L109) проверяет владельца, версию, токен, завершённость и подтверждение пропусков.
`garage_vehicle_action` меняет статус, триггер [on_close](../supabase/migrations/20261207181430_mechanic_payroll_formula.sql#L252) пишет `garage_payroll.revisions.result` и `frozen_lines`.
Возврат идёт через `garage_vehicle_action` без закрытия.
Проверки — [условия сверки](../tests/owner-review-model.test.mjs), [exercise_owner_review](../tests/owner_review_browser.py#L8),
[mechanic-payroll-formula.sql](../tests/mechanic-payroll-formula.sql#L70).

### Выдача акта

Форму акта в закрытом стандартном заказе обрабатывает [OwnerAct.submit](../src/owner-act.tsx#L83).
`garage_act_get` → [actPreview](../src/owner-act-model.ts#L61) → подготовка DOCX → `garage_act_save` → [garage_act.save_document](../supabase/migrations/20261206072500_grouped_act_prices.sql#L7) → скачивание.
[actQuote](../src/owner-act-model.ts#L37) сначала ищет сохранённые цены акта. Эту функцию используют и предпросмотр, и проверка перед созданием файла.
При первой выдаче со снимком состав и цены сохраняются в `garage_act.documents.pricing_snapshot`, триггер [capture_issued_amount](../supabase/migrations/20261207153000_act_payment_register.sql#L26) фиксирует итог в `issued_amounts`.
У старого акта без сохранённых цен сумма в реестре остаётся неизвестной.
При повторной печати такого документа используются доступные сейчас цены. Ограничение воспроизводит
[проверка старого акта](../tests/act-payments.sql#L66).
Проверки — [формат и цены](../tests/owner-act-model.test.mjs), [exercise_owner_act](../tests/owner_act_browser.py#L11),
[группировка](../tests/act-document.test.mjs#L132), [act-payments.sql](../tests/act-payments.sql).

## Деньги и отчёты

Суммы передаются в целых копейках. [workshopDay](../src/workspace-types.ts) и серверные
расчёты используют `Europe/Minsk`. Дата работы, дата акта и день движения денег могут попасть в разные месяцы.
Владельца определяет [garage_is_owner](../supabase/migrations/202611120001_orders.sql#L483) по активному
профилю `admin` и `auth.uid()`. Для расчётов эту проверку вызывает [garage_payroll.require_owner](../supabase/migrations/20261126150005_standard_order_payroll.sql#L54).

### Начислено за работу

«Расчёт механиков» → [Calculation](../src/order-payroll.tsx#L67) → `garage_order_payroll` → [read_order](../supabase/migrations/20261207181430_mechanic_payroll_formula.sql#L133).
В редакторе [payrollFund](../src/order-payroll-model.ts#L29) показывает фонд, а
[previewExcessKopeks](../src/order-payroll-model.ts#L44) проверяет введённую сумму относительно лимита.
При правке [save](../src/order-payroll.tsx#L82) вызывает `garage_save_order_payroll` → [save_order](../supabase/migrations/20261207181430_mechanic_payroll_formula.sql#L172).
Для закрытого заказа читается последняя сохранённая версия `garage_payroll.revisions.result`.
Явная правка использует сохранённые цены и версию формулы.
Для старого распределения `#pay` → [PayEditor](../src/pay-editor.tsx#L96) → `garage_pay_save_amounts` → `garage_pay.items` и `garage_pay.revisions`.
Проверки — [границы лимита](../tests/browser-order-payroll.py#L245), [этапы](../tests/browser-order-payroll.py#L144),
[order-payroll-model.test.mjs](../tests/order-payroll-model.test.mjs), [pay-amounts.sql](../tests/pay-amounts.sql).

### Выдано механику или подрядчику

`#cash-flow` → [MovementForm.save](../src/owner-cash-flow.tsx#L127) → `garage_add_cash_movement` → [garage_cash.add_movement](../supabase/migrations/20261207161823_dated_cash_movements.sql#L127).
Записывать движения в `garage_cash.movements` может только владелец.
`mechanic` привязан к активному аккаунту, `contractor` — к имени.
`mechanic_unpaid` с техническим 0 и `none` хранит только отметку ожидания.
[ManualRow.cancel](../src/owner-cash-flow.tsx#L225) → `garage_void_cash_movement` сохраняет причину отмены.
Проверки — [выбор и повтор](../tests/mechanic_payout_browser.py#L134), [ошибка списка](../tests/mechanic_payout_browser.py#L8),
[cash-movements.sql](../tests/cash-movements.sql).

### Личный остаток

`#my-pay` → [MyEarnings](../src/my-earnings.tsx) → `garage_my_statement`.
[garage_pay.my_statement](../supabase/migrations/20261207161823_dated_cash_movements.sql#L301) проверяет активную роль и `auth.uid()`.
Механику доступны только его доли из закрытых расчётов, завершённых исторических работ и закрытых кастомных заказов.
[my_payouts и my_unpaid_marks](../supabase/migrations/20261207161823_dated_cash_movements.sql#L243) выбирают его неотменённые записи.
[statementByVisit](../src/my-earnings-model.ts) показывает остаток при известной сумме и наличии выплат.
Проверки — [personal-statement.sql](../tests/personal-statement.sql), [my-earnings-model.test.mjs](../tests/my-earnings-model.test.mjs).

### Статус клиентского акта

`#act-payments` → [ActPaymentRow.save](../src/owner-act-payments.tsx#L31) → `garage_save_act_payment` → [garage_act.save_payment](../supabase/migrations/20261207161835_alfort_receipt_reconciliation.sql#L46) → `payment_revisions`.
[list_payments](../supabase/migrations/20261207153000_act_payment_register.sql#L51) читает замороженную сумму.
[summarizeActPayments](../src/act-payment-model.js#L22) отделяет `unknown` от `unpaid` и считает акты без известной цены отдельно.
Долг, итог по поступлению и движение денег суммируются в целых копейках (`bigint`).
[money](../src/pay-model.ts#L40) сохраняет копейки при выводе больших итогов и знак у отрицательных сумм меньше рубля.
Проверки — [act-payment-model.test.mjs](../tests/act-payment-model.test.mjs), [act-payments.sql](../tests/act-payments.sql).

### Поступление от клиента

[matchReceipt](../src/alfort-receipt-model.ts#L26) сверяет выбранные суммы и версии актов, дату и сумму из выписки.
Разница в одну копейку блокирует отправку. При потере ответа форма повторяет уже подготовленный запрос.
[OwnerAlfortReceipts.submit](../src/owner-alfort-receipts.tsx#L58) → [garage_save_alfort_receipt](../supabase/migrations/20261207161835_alfort_receipt_reconciliation.sql#L103) → `garage_act.alfort_receipts`, строки актов и версии статусов.
Отмена хранится отдельно.
Приём наличных без акта — `customer_cash`.
[OwnerCashFlow.load](../src/owner-cash-flow.tsx#L298) читает `garage_cash_movements` за месяц и все `garage_alfort_receipts`.
[cashFlowForMonth](../src/owner-cash-flow-model.ts) отбирает поступления по `received_on` и считает каждое один раз.
Проверки — [сверка актов](../tests/alfort-receipt-model.test.mjs), [browser-finance-cutoff.py](../tests/browser-finance-cutoff.py),
[alfort-receipts.sql](../tests/alfort-receipts.sql) и [owner-cash-flow-model.test.mjs](../tests/owner-cash-flow-model.test.mjs).

### Отчёт по работам

`#reports/activity` → [Reports](../src/reports.tsx#L6) → [workReport](../src/work-report.ts#L16) использует уже загруженный `garage_list_orders`.
Фильтр дат применяется к завершённым работам по [дню мастерской](../src/workspace-types.ts#L17).
Совместная работа входит в список один раз. В счётчике участий учитывается каждый участник из ответа.
Текущая очередь зависит от фильтра механика и сохраняется при смене периода.
Проверки — [подсчёт](../tests/work-report.test.mjs), [границы дат](../tests/workshop-day.test.mjs)
и [фильтры в кабинете](../tests/browser-orders.py#L434).

### Результат по дате работ

`#order-results` → [ResultEditor.save](../src/owner-order-results.tsx#L158) → [prepareResult](../src/owner-order-results-model.ts#L67) → `garage_save_order_result` → [garage_results.orders](../supabase/migrations/20261207161537_owner_finance_reports.sql).
`read_order` и [resultDraft](../src/owner-order-results-model.ts#L31) разделяют подсказки и сохранённые значения.
Новая ставка тонировки и подстановка плёнки должны относиться к одной версии.
[MonthReport](../src/owner-order-results.tsx#L272) читает `garage_order_results` по `work_date`.
[metricTotal](../src/owner-order-results-model.ts#L86) считает только известные значения.
Запись можно явно обновить с проверкой версии.
Автоматического пересчёта прошлого месяца при смене ставки нет.
Проверки — [подготовка сумм](../tests/owner-order-results-model.test.mjs),
[мобильная форма и повтор](../tests/order_results_browser.py#L5) и [order-results.sql](../tests/order-results.sql).

### Отдельная книга владельца

`#ledger` → [LedgerView](../src/ledger-view.tsx) → [readLedgerSheetVersion](../src/ledger-reconciliation-read.ts) → `garage_ledger_sheet / garage_ledger_context` одной версии.
[ownerResources](../src/owner-data.tsx#L75) создаёт кэш на время сеанса владельца.
При двух параллельных обновлениях [preloadLedger](../src/owner-data.tsx#L144) открывает лист только из принятого списка книг.
Если во время чтения расчёта [версия книги](../src/owner-data.tsx#L114) выросла, клиент повторно читает лист.
После трёх неудачных попыток сообщает о конфликте. [Тесты сеанса](../tests/owner-resources.test.mjs)
проверяют и выход из аккаунта во время запроса, и потерю доступа.
[LedgerForm.submit](../src/ledger-form.tsx#L199) → [applyLedgerEdits](../src/ledger-row-draft.ts#L24) → `garage_ledger_save_row`.
Форма передаёт ручное значение только по явной отметке. [Проверка правок](../tests/ledger-row-draft.test.mjs)
различает ноль, пустую ячейку, ошибку источника и возврат к формуле.
`garage_ledger.rows` и `garage_ledger.revisions` хранят строки и историю.
Частный экспорт декабря 2026 идёт отдельно через [createWorkbookExport](../supabase/functions/garage-workbook-export/handler.js#L70) → [garage_xlsx_december_snapshot](../supabase/migrations/20261207172642_closed_workbook_export.sql#L109) с проверкой привязки к владельцу.
Проверки — [browser-ledger.py](../tests/browser-ledger.py), [business-ledger.sql](../tests/business-ledger.sql), [workbook-export.sql](../tests/workbook-export.sql).

В [сверке двух журналов](order-settlement.md) второй лист проходит ту же проверку версии книги.
Для сопоставления используется [дата из ячейки A](../tests/ledger-reconciliation.test.mjs#L146).
Даже если строка содержит смещение часового пояса, берётся записанный календарный день.
[Контроль устаревшего ответа](../tests/browser-ledger-reconciliation.py#L153) проверяет отказ и повторное чтение.
При заполнении «Выемки» из закрытого кастомного заказа [customOrderExpenses](../src/order-settlement-prefill.tsx#L34)
собирает отдельные строки и начисления по работам. Две работы одного механика суммируются.
Если одну колонку пришлось бы разделить между [тёзками](../src/order-settlement-prefill.tsx#L17),
автоподстановка останавливается и ручной ввод остаётся в форме. То же правило действует
при неполных начислениях за работы кастомного заказа.
[Проверка автоподстановки](../tests/browser-ledger.py#L258) сверяет итог с двумя начислениями.
Сохранение строки меняет только журнал владельца. За движение денег отвечает отдельная операция.

## Профиль, настройки, фотографии и обновление PWA

- **Доступ механика.** [AccountForm](../src/mechanic-settings.tsx#L11) → [accountRequest](../src/mechanic-accounts.ts#L9)
  → [проверка владельца в garage-accounts](../supabase/functions/garage-accounts/handler.ts#L190).
  Заявку можно отправить до входа. Одобрение проходит через [manage_mechanic](../supabase/migrations/20261126184037_mechanic_registrations_and_order_removal.sql#L76).
  [refresh](../src/auth.js#L53) сверяет активный профиль при входе.
  Проверки — [обработчик](../tests/account-edge.test.mjs), [браузер](../tests/mechanic_access_browser.py)
  и [SQL](../tests/mechanic-registration-and-removal.sql).
- **Личные настройки владельца.** [OwnerPreferences](../src/owner-preferences.tsx#L16) хранит неподтверждённые правки
  в текущей вкладке отдельно по аккаунту. [garage_save_owner_preference](../supabase/migrations/20261127112816_owner_workspace_preferences.sql#L21)
  сохраняет подтверждённые значения в `garage_board.owner_preferences`.
  Проверки — [виджеты](../tests/browser-owner-widgets.py), [представления заказов](../tests/browser-order-views.py)
  и [разделение настроек](../tests/owner-workspace-preferences.sql).
- **Фотографии.** [OrderPhotos.save](../src/order-photos.tsx#L66) загружает файл по ID заказа в закрытый
  контейнер `garage-order-photos`. Повтор после обрыва ищет уже загруженный файл с тем же именем.
  [Чтение обычного заказа](../supabase/migrations/20261126145852_order_photos.sql#L34),
  [чтение кастомного](../supabase/migrations/20261126171123_custom_order_photos.sql#L10)
  и [загрузка до закрытия](../supabase/migrations/20261127112832_permanent_order_deletion.sql#L79)
  проверяются на сервере. Тесты — [интерфейс](../tests/browser-shift.py#L455) и [Storage](../tests/test-order-photos.py).
- **Установка и обновление.** [entry_files](../scripts/build-pages.py#L30) обходит зависимости Vite.
  [bundle](../scripts/build-pages.py#L58) выделяет ресурсы для автономного запуска.
  [sw.js](../sw.js#L21) обслуживает только разрешённые адреса без заголовка авторизации.
  Страница работы с паролем и запросы к базе в этот список не входят.
  Проверки — [состав сборки](../tests/test-build-pages.py) и [обновление, откат и офлайн](../tests/browser_cache.py#L36).

## Что определяет размер начисления

**Ставка.** `#mechanics` или `#pay` → [RateForm.save](../src/mechanic-rates.tsx#L49) → [garage_save_mechanic_rate](../supabase/migrations/20261126150005_standard_order_payroll.sql#L70).
Владелец задаёт процент и дату. Сервер проверяет предыдущее значение и ID запроса.
[work_lines](../supabase/migrations/20261126180356_wrapping_payroll_steps.sql#L13) берёт из `garage_payroll.rates` последнюю подходящую ставку на минскую дату выполнения. 1500 базисных пунктов = 15%.

**База и этапы.** Владелец задаёт условия клиента, ручные доли и поправки по исполнителям.
При наличии этапов исполнители берутся из отметок.
В [версии 2](../supabase/migrations/20261207181430_mechanic_payroll_formula.sql#L5) база — 80% зафиксированных цен прайса.
Остатки копеек распределяются по дробным частям.
Каждый основной исполнитель получает свой процент от базы работы.
На подготовку и загрев приходится по 3% базы выполненной оклейки без ручных долей.
Сумма этапа делится между его исполнителями.

**Бюджет и фонд.** В [расчёте заказа](../src/order-payroll.tsx) можно уточнить резерв и дополнительную сумму.
[calculate_current](../supabase/migrations/20261207181430_mechanic_payroll_formula.sql#L106) передаёт в `calculate` весь каталог заказа для бюджета, включая ещё не выполненные работы.
Лимит основных работ — 25% базы после вычета бюджетов обоих этапов.
Превышение показывается, начисления не обрезаются.
При закрытии фонд дополнительно получает положительную разницу между лимитом и прямыми начислениями.
Резерв — 5% отдельной [внутренней коммерческой суммы](../supabase/migrations/20261126145941_commercial_terms.sql#L87).

**Округление.** Ручные доли и введённая владельцем сумма для механика сохраняют точность до копейки.
[rounded](../supabase/migrations/20261207181430_mechanic_payroll_formula.sql#L61) округляет автоматическую часть за работы и этапы один раз **для каждого механика**. 10,50 + 10,50 у двоих дают 11 + 11.
[Тест закрытия](../tests/mechanic-payroll-formula.sql#L159) сравнивает предпросмотр со снимком.

**Показатели отчёта.** [TermsEditor](../src/owner-order-results.tsx#L38) задаёт исполнителя и ставку тонировки, нормативы плёнки Geely и нестандартного заказа.
`garage_save_order_result_terms` обновляет `garage_results.terms`.
[order_value](../supabase/migrations/20261207161537_owner_finance_reports.sql#L121) вычитает из выручки расходники, начисленный труд, назначенную тонировку, аренду и другие расходы.
`metricTotal` считает известные значения и их число.
[readLedgerFormula](../src/ledger-formula-parser.js) относится только к старой книге.

### Что можно дать Виталию настраивать

[Локальный пример сравнения](garage-rule-preview.html) открывается как файл. Переключатель
сравнивает два варианта округления на вымышленном заказе. Закрытый снимок одинаков в обоих вариантах.

1. Сохранить экран ставок. Добавить выбор точности округления, долей этапов, резерва и лимита
   из допустимых вариантов. Сервер должен проверять роль владельца, диапазоны и совместимость параметров.
2. Перед подтверждением показать старый и новый расчёт одного заказа по каждому исполнителю и общему итогу.
3. Хранить версии с автором, причиной и датой действия по Минску. При закрытии сохранять версию и снимок.
   Для отката выпускать новую версию. Ранее закрытые суммы и акты оставлять прежними.

## Что изменили и почему

Для первого шага выбрали путь от записи выплаты до личного остатка. Он проходит через
оба кабинета, а границу между записью и чтением можно проверить на одном примере.
Изменения разделены на локальные коммиты. `2cb2ac8` закрепил поведение, `5d9bcc9`
вынес расчёт выписки, `e040095` — расчёт месяца. Изменения экранов можно откатить
независимо друг от друга. Миграции и вызовы записи не менялись.

### Что мешало разобраться

- **Выписка механика.** В `MyEarnings` ключ строился при группировке и повторно в JSX,
  где считался и остаток. Разные ключи могли смешать два вида заказов с одинаковым ID.
  Теперь `statementByVisit` возвращает ключ, выплаты и остаток.
- **Итог месяца.** В `OwnerCashFlow` два вызова `map` меняли итог во время построения списка.
  Изменив фильтр строк, можно было изменить сумму. Теперь `cashFlowForMonth` отдельно
  учитывает денежные операции и сохраняет в списке отменённые записи.
- **Навигация.** Старые экраны смены и списка заказов скрывали действующие точки входа.
  Проверили граф импортов и сборку Vite. Перенесли единственный используемый `WorkChecklist`
  к форме передачи и убрали отключённые экраны со стилями.
  [Тесты маршрутов](../tests/navigation.test.mjs) сохраняют переходы по прежним ссылкам обеих ролей.
- **Смена аккаунта.** При ручном входе и восстановлении в другой вкладке старый профиль
  мог появиться после смены сеанса. Теперь [authChanged](../src/auth.js#L105) сразу убирает
  прежний экран, а [refresh](../src/auth.js#L53) сверяет пользователя с сеансом и профилем.
  Проверка SDK остаётся отложенной, чтобы не ждать блокировку внутри обработчика.
  После выхода фоновое обновление токена и восстановление прежнего профиля при возврате
  на вкладку не открывают кабинет. Для повторного входа в тот же аккаунт на этой вкладке
  войдите явно. Событие SDK не заменяет успешный результат отправки формы.
  При пересечении входа и выхода клиент ждёт завершения запроса и требует явного входа.
  Эта защита действует в открытом приложении. После перезагрузки новый контроллер
  проверяет сеанс, сохранённый SDK. Отзыв сохранённых сеансов на сервере не менялся.
  Проверки — [контроллер](../tests/auth-controller.test.mjs) и [смена ролей в браузере](../tests/browser-smoke.py#L302).
- **Названия.** `works[].payments` и `payout_kopeks` описывают начисления. Их легко принять
  за фактическую выдачу `mechanic`. В карте разделили источники. В формах стоит уточнить
  подписи, оставив контракт API прежним.
- **Проценты.** Подписи в `order-payroll.tsx` и `owner-review-panel.tsx` повторяют числа из SQL.
  При изменении формулы экран может показать устаревшие проценты. Для версий правил стоит
  брать их из серверного предпросмотра и проверять соответствие в браузере.
- **Визит.** `source_key` загрузчика, `visit_key` зеркала и адрес ячейки проверяются отдельно.
  Риск повторной публикации при переносе даты разобран в [продолжении](#два-визита-одного-автомобиля).
  Проверку перед самой записью сохранили.

### Проверка ревизии до переноса дизайна

На ветке `codex/garage-project-review` после `deaf52d` продолжили разбор по сценариям.
Проверяемая версия приложения — `f46212b`. Изменения разнесены по локальным коммитам.

| Область | Что раньше мешало | Где теперь искать правило |
| --- | --- | --- |
| [Передача машины](#оклейка-и-передача) | Черновик зависел от временной отметки и ответа сервера. Подпись повторялась на двух экранах | `boardWork`, `matchesSavedHandoff` и `handoffLabel` |
| [Обычный заказ](#создание-и-правка) | После конфликта в черновике могли остаться два варианта оклейки капота. Подарок мог стать платной работой | `mergeOrderDraft`, `giftAfterConflict` и `prepareOrderSave` |
| [Кастомный заказ](#кастомная-работа) | Проверка двойного учёта смешивалась с построением формы | `customOrderDraft` и `customOrderIssue` |
| [Сверка](#проверка-владельцем-и-закрытие) и [акт](#выдача-акта) | Нужно было вручную проверять, какие суммы показаны и какая версия сохраняется | `reviewProblem`, `closingPayrollAmounts`, `actQuote` и `actPreview` |
| [Поступления](#поступление-от-клиента) и [результат](#результат-по-дате-работ) | Проверки сумм, ставок и версии акта терялись среди полей формы | `matchReceipt`, `prepareTerms` и `prepareResult` |
| [Личная книга](#отдельная-книга-владельца) | Запоздавший ответ мог открыть старый лист. Из формы было трудно понять, какие ячейки заменятся | `preloadLedger`, `readLedgerSheetVersion` и `applyLedgerEdits` |
| [Вход](#профиль-настройки-фотографии-и-обновление-pwa) | Старое уведомление SDK могло повторно показать прежний кабинет | `authChanged` и `refresh` |
| [ALFORT](#alfort) | После сортировки ссылка из проверки могла вести в другой визит с тем же номером строки | `reviewRows`, уникальное совпадение по источнику, дате и VIN |

В `npm run check:garage -- all` на изолированном PostgreSQL 17 прошли проверка типов,
351 тест Node, 11 проверок сборки и публикации на вымышленных ответах, 27 проверок импорта,
44 проверки SQL книги, 6 финансовых SQL-сценариев, проверка зеркала ALFORT, 10 наборов
Chromium и серверные проверки с параллельными сеансами. Отдельно проверены виджеты и виды заказов.
В WebKit прошли восемь сценариев, включая конфликт цены, передачу, смену профиля и выбор визита.
Все записи были вымышленными. К рабочим аккаунтам и таблицам не подключались. Публикации не было.

Старая и новая версии дали одинаковые результаты для 6 912 вариантов кастомного заказа,
80 сочетаний фильтров на 240 заказах и 4 000 дат мастерской.
Независимая проверка выявила дополнительные случаи для входа, заказов, книги и ALFORT.
Они воспроизведены и закреплены тестами. [Открытые решения](#открытые-решения) собраны отдельно.

### Открытые решения

1. Должен ли обычный список получателей ограничиваться исполнителями заказа? Сейчас `MovementForm`
   берёт все активные аккаунты, а `garage_cash.add_movement` проверяет роль и активность.
   Нужен ли отдельный путь для аванса или исправления без начисления? При смене заказа
   форма сохраняет видимого получателя и сумму. Нужно ли запрашивать их заново?
2. По какой дате применять будущую версию формулы, если заказ начат до её ввода,
   а работы выполнены в разные дни? Какие параметры и диапазоны можно менять?
3. Нужна ли сверка после полной перезагрузки приложения при потерянном ответе?
   В текущем сеансе повтор сохраняет ID даже при закрытии меню. После перезагрузки
   сначала нужно проверить историю. Две одинаковые по сумме выплаты могут быть действительными.
4. Как учитывать смену самой акции между подтверждением и сохранением? Сейчас запрос
   содержит версию цены, а код подарка сервер [берёт из действующего предложения](../supabase/migrations/20261206110001_wrapping_operations.sql#L145).
   Если обе работы уже в заказе и версии их цен совпадают, подмена предложения может изменить
   выбор подарка. Для строгой проверки нужно согласовать передачу кода или версии акции
   и совместимость со старыми версиями PWA. Серверный контракт сохранён.
5. Кто должен попадать в счётчик участий в отчёте по работам? Сейчас он учитывает
   весь список `participants`, а карточка при сверке показывает подтвердивших работу.
   Подсчёт оставлен прежним. От него не зависят начисления и выплаты.

Полный набор [проверен на PostgreSQL 17](#полный-postgresql-17). Остаётся согласовать
выбор получателя на примерах с авансом.

### Объединение с вариантом A

Отдельная локальная ветка `codex/garage-review-operational-a` объединяет ревизию `b5d18a6`
и снимок готового дизайна `5fe7716`. Основная копия и исходники в ветке дизайна сохранены.
Названия вкладок и маршруты берите из [краткой карты](how-garage-works.md), правила оформления — из [DESIGN.md](../DESIGN.md).

- [«Сегодня»](../src/workshop-today.tsx#L143) открывает текущие работы, план и очередь проверок.
  [Меню](../src/workspace-navigation.tsx#L116) сохраняет исходный экран. Стрелка слева от крестика
  открывает предыдущий уровень, крестик закрывает меню. [Тест навигации](../tests/browser-workshop.py#L241)
  проверяет переходы, размеры кнопок и возврат фокуса. При входе по [прямой ссылке](../tests/browser-workshop.py#L350)
  крестик и Escape открывают «Сегодня». [Маршрутизатор](../src/workspace-route.ts) меняет адрес
  и запись истории вместе. Иначе в WebKit меню могло блокировать страницу после закрытия.
- [Комментарий механика](../src/handoff-draft.ts#L9) можно восстановить в той же вкладке.
  В памяти вкладки остаются текст, привязка к профилю, заказу и версии. После восстановления
  нужна [явная проверка](../tests/browser-workshop.py#L143). Отправка по-прежнему сверяет подтверждённых исполнителей и остаток.
- [Выплата](../src/finance-submission.ts#L89) и [банковское поступление](../src/finance-submission.ts#L99)
  имеют разные запросы. После потери ответа владелец может явно повторить исходный запрос,
  даже вернувшись в меню. В браузерное хранилище команда не записывается.
  [Тест повтора](../tests/finance-submission.test.mjs) проверяет исходную сумму, версии и ID.
  [Параллельные формы](../tests/finance_dialog_browser.py#L5) проверяют, что поздний ответ
  из меню не стирает другой черновик. [Исправление выплаты](../tests/mechanic_payout_browser.py#L77)
  требует доступного заказа после повторной загрузки списка.

## Проверки

Использованы Node 24, Python 3.13, Playwright 1.65.2 и вымышленные данные. Для Chromium
локальный скрипт через `CHROMIUM` убирал передаваемый тестами `--no-sandbox`.
Штатные команды и зависимости описаны в [garage-checks.md](garage-checks.md).

| `check:garage` | Старт (`14262c9`) | Результат |
| --- | --- | --- |
| Без аргументов | Типы, 262 теста Node, 5 + 6 проверок Python прошли | Типы, 269 тестов Node, 5 + 6 проверок Python прошли |
| `-- finance` | 6 сценариев PGlite прошли | Все 6 прошли, включая повтор выплаты и отдельную отметку ожидания |
| `-- browser` | 10 наборов прошли | 10 наборов прошли, включая новый путь через два кабинета |
| `-- ledger` | 27 тестов Python и 44 проверки SQL прошли | 27 тестов Python и 44 проверки SQL прошли |
| `-- db` | Нет Docker и сокета | В первой сессии заблокирован. [Затем пройден](#полный-postgresql-17) |

Все доступные проверки прошли и на старте. Новый `exercise_mechanic_payout` сначала
выполнили на исходной сборке. Дополнительно связали Chromium с PGlite через временный
обработчик тестовых RPC. Из трёх активных механиков двое имели начисления.
После потери ответа и повтора первый увидел 123,46 − 50,00 = 73,46 BYN, второй — только
свои 77,00, третий — пустую выписку. После отмены вернулась отметка ожидания.
Текст 14 состояний до и после совпал. Из 14 снимков 12 совпали полностью, два отличались
на три пикселя каждый.

Проверили запуск Vite и оба входа с вымышленными настройками. При 320, 390 и 1440 px
проверили поиск заказа, различие между неоплаченным и неотмеченным актом, переход
к строкам синхронизации и пример правил, в том числе с клавиатуры.
От README прошли по ссылкам до обеих кнопок передачи, округления и привязки ALFORT.
Каждый путь приводит к коду и проверке. Для округления нужен `db`, поскольку
[список сценариев finance](../tests/run-finance-tests.mjs) этого примера не содержит.

Дополнительно в PGlite прошли `mechanic-payroll-formula.sql`, `wrapping-operations.sql`,
`custom-work-accruals.sql`, `alfort-mirror-cutover.sql` и `alfort-direct.sql`.
Временный скрипт обработал команды `\gset`, добавил тестовый прайс из [test-team-workflow.py](../tests/test-team-workflow.py#L553)
и подключил встроенное расширение `pgcrypto`.
Независимая проверка `garage_reviewer` по `14262c9..e040095` регрессий не выявила.
В первом прогоне отсутствие Docker и `/var/run/docker.sock` заблокировало проверки конкурентных транзакций.
Развёртывания, приёмки с реальными аккаунтами и обращений к рабочим таблицам не было.

## Два визита одного автомобиля

Продолжение от 14 декабря 2026 на чистой базе `b865f04`. В [проверках загрузчика](../tests/existing-sheet-alfort.test.mjs#L129)
и [сценарии SQL](../tests/alfort-mirror-cutover.sql#L176) один автомобиль приезжает дважды.
У каждой даты свой заказ и своя заметка. Ниже показан результат при включённом рабочем списке ALFORT.

| Что пришло из таблицы | Результат |
| --- | --- |
| Обе даты, затем строки поменялись местами | За каждой датой остаются её заказ и заметка. |
| Неполное чтение с одной датой | Во входных данных один визит отсутствует. В зеркале по-прежнему две записи. |
| Полный снимок с одной датой | В списке один визит. VIN ещё есть в таблице, в архив он не попадает. В базе остаются оба заказа. |
| Вместо пропавшей даты появилась новая | Новая строка ждёт проверки без привязки. Оставшийся заказ не меняется. |
| Вернулась исходная дата | Оба визита снова связаны со своими заказами. Новых заказов нет. |

Ошибку чтения и успешно прочитанный пустой лист [проверяем отдельно](../tests/existing-sheet-alfort.test.mjs#L159).
При ошибке время первого наблюдения сохраняется. Пустое чтение сбрасывает ожидание стабильности.

Сначала `486eb4f` закрепил прежнее поведение. Затем `a55039b` заменил вложенное условие в `runFeed`
на явную проверку `couldReplaceMissingVisit`. Список пропавших визитов строится один раз за чтение.
Повтор и новая строка используют одинаковую подготовку полей. Правила публикации, SQL-функции и запись в лист не менялись.

Команда `npm run check:garage -- alfort` (`d8de954`) запускает тесты обоих профилей и SQL-сценарий
в отдельной базе PGlite. [Подготовка](garage-checks.md) общая с `finance`. На этой версии прошли
194 теста Node и `alfort-mirror-cutover.sql`. Независимая проверка `garage_reviewer` по
`b865f04..d8de954` регрессий не выявила.

Дополнительные проверки временными скриптами выполнялись отдельно от штатных команд.

- На 9 600 синтетических чтениях оба варианта `runFeed` выдали одинаковые запросы, состояния и причины проверки.
- В шести вызовах [createPullHandler](../supabase/functions/pull-manager-sheets/handler.ts#L176)
  с подменой HTTP на функции PGlite появилось ровно два заказа. Сохранились их ID и заметки.
- Тесты обнаружили перестановку ожидаемых ID в копии SQL-сценария и все пять намеренных ошибок
  в копиях загрузчика, включая подмену сбоя чтения пустым листом.

Быстрая проверка выросла с 269 до 272 тестов Node. Типы и 11 проверок Python прошли.
В `-- all` прошли также `ledger`, `finance`, SQL для ALFORT и 10 браузерных наборов.
В этом прогоне `-- all` и `-- db` остановились до тестов PostgreSQL 17 из-за отсутствия Docker.
Обмена с реальным листом не было.

## Расчёт и получатель выплаты

Продолжение от 14 декабря 2026 на чистой базе `31c15b4`. Сначала `edf946d` закрепил
поведение двух экранов и личной выписки. Изменения можно проверить по отдельности.

- **Начисления (`0382232`).** Для открытого заказа [payrollFund](../src/order-payroll-model.ts#L29)
  использует в версии 2 основные начисления, в прежней версии — всю сумму. Для закрытого
  заказа берёт сохранённые значения. [Предупреждение при правке](../src/order-payroll-model.ts#L44)
  учитывает исходную автоматическую сумму этапа, даже если ручная поправка её уменьшила.
  Если сумма другого исполнителя неизвестна, превышение тоже неизвестно.
  [Сверка при закрытии](../src/owner-review-model.ts#L62) показывает отдельный ответ `garage_review_snapshot`.
- **Получатели (`0022ff6`).** [garage_mechanic_accounts](../supabase/migrations/20261126184037_mechanic_registrations_and_order_removal.sql#L24)
  возвращает владельцу аккаунты. [payoutRecipients](../src/owner-cash-flow-model.ts#L47)
  оставляет активные в исходном порядке. Для одинаковых имён добавляет почту или первые восемь
  символов ID. В запрос уходит полный ID. Список по-прежнему включает людей без доли в заказе.
- **Исправление формы (`0f913a8`).** Раньше после выбора механика, перехода к расходам и возврата
  к выплате при сбое загрузки список был пустым, а форма отправляла прежний ID. Браузер пропускает
  проверку отключённого поля. Теперь [кнопка и обработчик](../src/owner-cash-flow.tsx#L76) требуют
  совпадения с доступным аккаунтом. [exercise_recipient_reload](../tests/mechanic_payout_browser.py#L8)
  проверяет загрузку, ошибку, недоступность прежнего получателя и выбор нового для выплаты и отметки.

Временный тест связал собранную PWA с изолированной PGlite. У двух механиков были начисления,
третий получил только отметку ожидания. Ввод 11,60 BYN точно достиг лимита, 11,61 дал превышение
на копейку. После возврата к автоматическому расчёту и закрытия сумма осталась 22,00 BYN.
Из 10,00 BYN первого механика выдали 4,57. Его остаток составил 5,43 BYN. Повтор с тем же ID
не продублировал запись. Второй видел свои 12,00 BYN, третий — отметку без суммы.

На 20 000 примерах суммы фонда и видимые предупреждения до и после изменений совпали.
При одинаковой прокрутке совпали 11 снимков штатного пути, включая ширины 320, 390 и 1440 px.
Отдельно проверили смену вида движения. В запросах по подрядчику, расходам и наличным
от клиента `p_mechanic_id` оставался `null`. На исходной сборке удалось воспроизвести отправку
скрытого ID для обоих видов записи механику. После исправления таких запросов не было.

На старте прошли 272 теста Node, после правок — 280. Прошли проверка типов, 11 проверок Python,
10 браузерных наборов и профили `finance`, `ledger` и `alfort`. Независимая проверка
`garage_reviewer` по `31c15b4..0f913a8` замечаний не выявила. При запуске на macOS
команды `-- db` и `-- all` остановились до тестов PostgreSQL 17 из-за отсутствия Docker.
Рабочие данные, действующие права и серверные расчёты не менялись.

## Полный PostgreSQL 17

14 декабря 2026 года проверили `620182f` в одноразовой локальной Ubuntu 24.04 на ARM64.
Перед запуском сверили с Git все 373 отслеживаемых файла, включая 61 миграцию.
Docker работал внутри виртуальной машины. У неё не было общих папок с Mac,
а на время тестов исходящие подключения к внешней сети были заблокированы. Docker
использовал [закреплённый образ](garage-checks.md), `--network none` и временный каталог
данных в памяти. Сервер подтвердил PostgreSQL 17.11 и `plpgsql.check_asserts = on`.
В Chromium проверены изоляция процессов, сети и Seccomp-BPF.

- `npm run check:garage -- db` прошёл за 48 с. Проверены [права на фотографии](../tests/test-order-photos.py),
  [конкурентные отметки, изменения ставок и закрытие](../tests/test-team-workflow.py),
  [выдача актов](../tests/act_issuance.py), сохранность истории при обновлении схемы
  и [обмен ALFORT](../tests/alfort_roundtrip.py) на вымышленных данных.
- `npm run check:garage -- db dist` прошёл за 147 с. В этом варианте Chromium
  работал с тестовой сборкой, а запросы экранов попадали в PostgreSQL через
  [локальный транспорт](../tests/team_browser.py). Проверены четыре сессии, передача
  и возврат заказа, цены, начисления и мобильный сценарий ALFORT.
- `npm run check:garage -- all` прошёл за 231 с. Включены проверка типов, 280 тестов
  Node, 38 проверок Python, SQL на PGlite, 10 браузерных наборов и повторный прогон
  PostgreSQL с собранным приложением.

Отдельно прошли четыре сценария `tests/run-*-tests.sh` для заказов, менеджерского ввода,
чтения листа и правки владельцем. [test-alfort.py](../tests/test-alfort.py#L280) проверил
активный и закрытый визит при 320, 390 и 1280 px. Все 44 проверки [business-ledger.sql](../tests/business-ledger.sql)
повторили на PostgreSQL 17 с начальной схемой из [теста книги](../tests/run-ledger-tests.mjs).
Вместе со штатным набором выполнены все 40 SQL-файлов из `tests/`, включая подготовку БД.

Дополнительные временные проверки подтвердили, что параллельный повтор с тем же ID
создаёт одну выплату. Попытка повторить этот ID с другим получателем отклонена.
Повторная отмена сохраняет историю и начисление. В четырёх сессиях Chromium повторили
[сценарий выплаты](#расчёт-и-получатель-выплаты) на PostgreSQL. После закрытия сохранились
22,00 BYN начислений, у первого механика осталось 5,43 BYN, у третьего была только
его отметка ожидания.

Проверяли локальную копию на синтетических данных. Публикации, развёртывания,
проверок рабочих аккаунтов и записи в реальные таблицы не было.

<details>
<summary>Исходное задание и предварительные наблюдения до ревизии</summary>

Рабочая база: main `aa5a810` и локальный тестовый harness `ca212d8`.
Работа ведётся в `codex/garage-project-review`. Главная рабочая копия и изменения
варианта A в `garage_stock-act-payments` не входят в базу и не должны быть затёрты.

## Цель для GPT‑6.3 Astra в Persistent Mode

Проведи полную ревизию Garage_stock и улучшай проект короткими проверяемыми
этапами. Веди в этом файле исходные наблюдения, принятые решения, результаты
прогонов, открытые вопросы и следующий шаг. Не переписывай приложение целиком.
Предлагай и проверяй небольшие изменения на синтетических данных. Для
обратимых решений продолжай без ожидания ответа; вопросы, которые меняют правила
реальных расчётов, собери вместе. Не публикуй ветку или релиз, не подключай боевую
БД или таблицы, не меняй реальные права, ставки, акты и выплаты.

1. **Интерфейс.** Проверь задачи владельца и механика от навигации до результата.
   Для механика: открыть назначенный заказ, завершить работу с телефона, понять
   собственное начисление и остаток выплаты. Для владельца: найти заказ, сравнить
   начислено/выплачено, увидеть неоплаченные и неотмеченные акты, проверить
   журнал синхронизации. Менеджеры продолжают работать в Google Sheets.
   Проверь 320 и 390 px, клавиатуру и десктоп. Посмотри вариант A в отдельной ветке,
   прежде чем править экран «Оплата актов». Не называй локальные тесты полевой
   проверкой.
2. **Архитектура.** Составь карту входов, экранов, RPC, миграций, Sheets и архивов.
   Предложи отдельные границы для заказов, работ, расчётов, денежных движений и
   синхронизации. Сохрани совместимость маршрутов, сохранённых актов и принцип
   идентификации заказа по VIN и визиту. Выбирай по одному изменяемому участку
   и сначала добавляй тест поведения, которое должно сохраниться.
3. **Владелец.** Начни с локального прототипа «Правила расчёта» с просмотром
   действующих правил и сравнением черновика со старой версией. Не выдавай
   доступ к SQL/JS. Разрешай ограниченные параметры и допустимые правила,
   а не произвольное исполнение кода. Раздели ставку механика, базу расчёта,
   округление, начисление и фактическую выплату; чекбокс ALFORT означает
   завершение, а не оплату. Для новых правил спроектируй серверную проверку
   роли, черновик, предварительный расчёт на примере, дату действия, историю
   изменений и откат новой версией. Не меняй прошлые акты или закрытые расчёты
   автоматически. Остальным показывай только их разрешённые данные.

**Стоп первой итерации:** карта потоков и приоритетов; один локальный
интерактивный прототип настроек с синтетическим примером и понятными границами
доступа; зелёные доступные проверки с указанием, что не выполнено. До
изменения формулы в production должны быть отдельное решение о бизнес-правилах,
серверная авторизация и проверка миграции в изоляции.

## Первый срез по коду

- `src/navigation.js`: роли уже разделены, но внутри «Отчёты и история»
  соседствуют отчёты, распределение оплаты и учёт. Не добавлять ещё один
  пункт нижней навигации без проверки. Проверить прямой маршрут к «Мои
  выплаты» и доступность ссылки с телефона.
- `src/mechanic-rates.tsx`: у владельца уже есть ставки с датой действия,
  историей, защитой от устаревшей версии и повторной отправки. Это образец
  взаимодействия для новых правил; отдельный редактор ставок не нужен.
- `supabase/migrations/20261207181430_mechanic_payroll_formula.sql`: формула
  базы, доли этапов, резерва, лимита и округления находится в базе. Существующую
  формулу оставить вариантом по умолчанию. Не подменять её клиентским расчётом.
  Закрытие фиксирует снимок. Начисления и реальные выплаты — разные записи.
- `src/ledger-formula-parser.js`: ограниченный вычислитель формул старой книги
  не является редактором правил начисления. Не подключать его к серверному
  расчёту зарплаты без отдельного решения.
- `src/owner-cash-flow.tsx`: проверить обычный выбор получателя на закрытом
  заказе при трёх активных механиках, из которых один не работал над машиной.
  Отдельный вопрос: нужен ли явный путь для реального аванса или исправления
  записи без начисления. Не отменять уже сохранённые выплаты и не менять
  историю.
- Минимальные примеры: два автоматических начисления по 10,50 BYN округляются
  по отдельности (11 + 11), выплата 50,00 из 123,46 оставляет 73,46 к выплате,
  неотмеченный акт не попадает в сумму «Не оплачено». После смены тестового
  правила старый закрытый снимок неизменен.

</details>
