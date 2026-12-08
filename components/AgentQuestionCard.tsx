import { Scroll, signal, Text, View } from "nsh";
import { Button, Input } from "nsh/base";
import type { AcpQuestion, QuestionField, QuestionResponse } from "../bridge/acp";
import { UiButton, UiIcon } from "../ui";
import { SUBTLE_SCROLLBAR_THEME } from "../ui/scrollbar";

const BOOLEAN_CHOICES = [
  { value: "true", title: "Yes", description: null },
  { value: "false", title: "No", description: null },
];

export function AgentQuestionCard(props: {
  question: AcpQuestion;
  onAnswer: (response: QuestionResponse) => void;
}) {
  const answers = signal(new Map(props.question.fields.map((field) => [field.name, field.initial])));
  const error = signal("");
  const values = (field: QuestionField) => answers().get(field.name) ?? [];
  const update = (field: QuestionField, selected: string[]) => {
    answers.update((current) => new Map(current).set(field.name, selected));
    error.set("");
  };
  const submit = (response: QuestionResponse) => {
    try {
      props.onAnswer(response);
    } catch (err) {
      error.set(err instanceof Error ? err.message : String(err));
    }
  };
  const sendAnswer = () => {
    const content: Extract<QuestionResponse, { action: "accept" }>["content"] = Object.create(null);
    for (const field of props.question.fields) {
      const selected = values(field);
      const first = selected[0];
      if (first === undefined || (first.trim() === "" && field.kind !== "choice")) {
        if (field.kind === "multiple" && field.required) content[field.name] = [];
        continue;
      }
      switch (field.kind) {
        case "multiple":
          content[field.name] = selected;
          break;
        case "boolean":
          content[field.name] = first === "true";
          break;
        case "number":
        case "integer":
          if (!Number.isFinite(Number(first))) {
            error.set(`Enter a number for ${field.title}.`);
            return;
          }
          content[field.name] = Number(first);
          break;
        case "choice":
        case "text":
          content[field.name] = first;
          break;
      }
    }
    submit({ action: "accept", content });
  };

  return (
    <View testID="agent-question" class="shrink-0 gap-2 rounded-xl border border-hairline bg-card p-2.5">
      <View class="flex-row items-start gap-2">
        <UiIcon name="MessageSquare" size={13} tone="icon" />
        <Text accessibilityLiveRegion="polite" class="flex-1 text-foreground text-(--type-body-size)/(--type-body-leading)">
          {props.question.title}
        </Text>
      </View>
      <If when={props.question.fields.length > 0}>
        <Scroll scrollbar={SUBTLE_SCROLLBAR_THEME} class="max-h-57" contentClass="gap-2.5">
          <Each of={props.question.fields} key={(field) => field.name}>
            {(field) => {
              const options = () => field().kind === "boolean" ? BOOLEAN_CHOICES : field().choices;
              const isChoice = () => ["choice", "multiple", "boolean"].includes(field().kind);
              return (
                <View class="gap-1">
                  <Text class="text-foreground text-(--type-control-size)/(--type-control-leading)">
                    {field().title}{field().required ? "" : " · optional"}
                  </Text>
                  <If when={field().description}>
                    {(description) => <Text class="text-muted-foreground text-(--type-caption-size)/(--type-caption-leading)">{description()}</Text>}
                  </If>
                  <If when={isChoice()} else={
                    <Input
                      accessibilityLabel={field().title}
                      value={values(field())[0] ?? ""}
                      onChange={({ value }) => update(field(), [value])}
                      class="h-7 rounded-md border border-hairline bg-field px-2 text-foreground focus-visible:border-ring text-(--type-control-size)/(--type-control-leading)"
                    />
                  }>
                    <Each of={options()} key={(option) => option.value}>
                      {(option) => {
                        const selected = () => values(field()).includes(option().value);
                        return (
                          <Button
                            accessibilityLabel={option().title}
                            selected={selected()}
                            class="min-h-7 flex-row items-start gap-2 rounded-md px-2 py-1.5 hover:bg-field focus-visible:bg-field"
                            classList={{ "bg-selection-row": selected() }}
                            onPress={() => {
                              const value = option().value;
                              const current = values(field());
                              if (selected()) {
                                update(field(), current.filter((item) => item !== value));
                              } else {
                                update(field(), field().kind === "multiple" ? [...current, value] : [value]);
                              }
                            }}
                          >
                            <View class="size-3 shrink-0 items-center justify-center mt-px">
                              <If when={selected()} else={<View class="size-2 rounded-full border border-border" />}>
                                <UiIcon name="Check" size={12} tone="accent" />
                              </If>
                            </View>
                            <View class="flex-1 min-w-0 gap-0.5">
                              <Text class="text-foreground text-(--type-control-size)/(--type-control-leading)">{option().title}</Text>
                              <If when={option().description}>
                                {(description) => <Text class="text-muted-foreground text-(--type-caption-size)/(--type-caption-leading)">{description()}</Text>}
                              </If>
                            </View>
                          </Button>
                        );
                      }}
                    </Each>
                  </If>
                </View>
              );
            }}
          </Each>
        </Scroll>
      </If>
      <If when={error()}>
        <Text accessibilityLiveRegion="polite" class="text-destructive text-(--type-control-size)/(--type-control-leading)">{error()}</Text>
      </If>
      <View class="flex-row justify-end gap-1.5">
        <UiButton label="Skip" size="sm" variant="ghost" onPress={() => submit({ action: "decline" })} />
        <UiButton label="Send answer" size="sm" variant="primary" onPress={sendAnswer} />
      </View>
    </View>
  );
}
