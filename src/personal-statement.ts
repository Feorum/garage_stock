import { useMechanicData } from './mechanic-data';
import { useResource } from './workspace-resource';

export function usePersonalStatement() {
  const { statement } = useMechanicData();
  const { data, failed } = useResource(statement);
  return { visits: data, failed, refresh: () => statement.refresh(true) };
}
