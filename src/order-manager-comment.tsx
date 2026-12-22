import './order-manager-comment.css';

export function OrderManagerComment({ comment, owner = false }: { comment?: string | null; owner?: boolean }) {
  const text = comment?.trim();
  if (owner) return <section class="owner-visit-box order-manager-comment" aria-label="Комментарий менеджера">
    <h3>Комментарий менеджера</h3><p>{text || 'Нет комментария.'}</p>
  </section>;
  return <section class="order-manager-comment" aria-label="Комментарий к Заказу">
    {text ? <><h3>Комментарий к Заказу</h3><p>{text}</p></> : <p>Комментарий к Заказу - Нет.</p>}
  </section>;
}
