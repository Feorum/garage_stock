import './order-manager-comment.css';

export function OrderManagerComment({ comment }: { comment?: string | null }) {
  const text = comment?.trim();
  return <section class="order-manager-comment" aria-label="Комментарий к Заказу">
    {text ? <><h3>Комментарий к Заказу</h3><p>{text}</p></> : <p>Комментарий к Заказу - Нет.</p>}
  </section>;
}
