describe("home screen", function()
  test("adds two numbers", function(calc)
    calc:type("2+2\n")
    expect_variable(calc, "Ans"):to_be(4)
  end)

  test("shows the answer", function(calc)
    calc:type("6*7\n")
    calc:run{until_stable = true}
    local found = false
    for _, line in ipairs(calc:screen_text()) do
      if line:find("42", 1, true) then
        found = true
      end
    end
    expect(found):to_be_truthy()
  end)
end)
