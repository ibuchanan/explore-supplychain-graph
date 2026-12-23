import ForgeReconciler, {
  ErrorMessage,
  Form,
  Label,
  Stack,
  Text,
  Textfield,
  useForm,
  useProductContext,
} from "@forge/react";
import { useState } from "react";
import { view } from "./bridge";

type Inputs = { connection: string; document: string };
const fields = [
  ["connection", "Incoming Peer Connection ID"],
  ["document", "Workdown document ID"],
] as const;

function ConfigForm({ defaults }: { defaults: Partial<Inputs> }) {
  const { register, handleSubmit, getValues, getFieldId, formState } =
    useForm<Inputs>({
      defaultValues: {
        connection: defaults.connection ?? "",
        document: defaults.document ?? "",
      },
    });
  const [failed, setFailed] = useState(false);
  async function submit(inputs: Inputs) {
    try {
      await view.submit(inputs);
      setFailed(false);
    } catch {
      setFailed(true);
    }
  }
  return (
    <Form onSubmit={handleSubmit(submit)}>
      <Stack space="space.100">
        <Text>Use exact IDs or Jira Automation smart values.</Text>
        {fields.map(([name, label]) => {
          const { onChange, ...field } = register(name, { required: true });
          return (
            <Stack key={name} space="space.050">
              <Label labelFor={getFieldId(name)}>{label}</Label>
              <Textfield
                {...field}
                onChange={(event) => {
                  void onChange(event);
                  void submit({ ...getValues(), [name]: event.target.value });
                }}
              />
              {formState.errors[name] && (
                <ErrorMessage>Enter a value for this field.</ErrorMessage>
              )}
            </Stack>
          );
        })}
        {failed && <ErrorMessage>Could not save action inputs.</ErrorMessage>}
      </Stack>
    </Form>
  );
}

function App() {
  const context = useProductContext();
  return context ? (
    <ConfigForm defaults={context.extension["data"]?.inputs ?? {}} />
  ) : (
    <Text>Loading…</Text>
  );
}

ForgeReconciler.render(<App />);
