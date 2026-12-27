// Historical revision 0. Keep this wording immutable: existing drafts point
// to this version. Use a new revision for any future default wording.
import { clauses } from './clauses';
import type { ContractTemplate } from './document-text';
import type { ClientProfile } from './profiles';

export function baseTemplate(kind: ClientProfile['kind']): ContractTemplate {
  const company = kind === 'company';
  const client = company
    ? '{Заказчик}, именуемое в дальнейшем «Заказчик», в лице {Представитель}, действующего на основании {Основание клиента}'
    : '{Заказчик}, именуемый в дальнейшем «Заказчик»';
  return {
    title: 'ДОГОВОР № {Номер}',
    opening: client + ', и {Мастерская}, именуемого в дальнейшем «Исполнитель», в лице ' +
      '{Должность} {Подписант}, действующего на основании {Основание мастерской}, ' +
      'с другой стороны, заключили договор о нижеследующем:',
    terms: clauses('{Срок}', company).join('\n'),
  };
}
